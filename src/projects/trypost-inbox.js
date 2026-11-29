import { createHash } from 'node:crypto';
import { minutesOf } from '../config.js';

const DIGEST_LINES = 8;
// Re-checks of a reply TryPost accepted but had not sent yet: waits before each one (bounded).
const CHECK_BACKOFF_MS = [30_000, 60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000, 15 * 60_000, 30 * 60_000];
const NO_PERMISSION = 'Bu etkileşime cevap verme yetkin yok.';
// Buttons only people who may reply get (Hermes replies with the same TryPost token).
const REPLIER_ACTIONS = new Set(['ib_reply', 'ib_hermes', 'ib_all_hermes', 'ib_send', 'ib_edit', 'ib_cancel']);
// Interactive message bodies take 1024 characters: a longer draft is shown in a message of its own first.
const CONFIRM_LIMIT = 1000;
// The request_id prefix of every reply Echo sends (replyRequestId); TryPost's `via: echo` comes from it.
const ECHO_REQUEST_PREFIX = 'echo-ib-';

// Meta's limits: an interactive body or a rendered template body takes 1024 characters, a text message 4096.
// Lengths are counted in UTF-16 units (an emoji counts 2), which is never less than what Meta counts.
const BODY_LIMIT = 1024;
const TEXT_LIMIT = 4096;
const BODY_MARGIN = 24;
// The "@author: text" parameter ({{3}}) of the notification templates is never longer than this.
const TEMPLATE_PARAM_MAX = 600;
// The "Cevapla" prompt is a text message: room for the item's whole text.
const PROMPT_LIMIT = TEXT_LIMIT - 96;
const FULL_HINT = 'Mesajın tamamı için bu bildirime “tamamı” yaz.';
// The hint of an item with a photo (a template cannot carry it; "tamamı" or "Cevapla" sends it).
const MEDIA_HINT = 'Görseli ve mesajın tamamını görmek için bu bildirime “tamamı” yaz.';
// Told once to a read-only recipient who pressed "Okundu" on a template whose text was cut or that has a photo.
const TEMPLATE_FULL_HINT = 'Mesajın tamamını görmek istersen bu bildirime “tamamı” yaz.';
// TryPost's text for a DM photo: the photo may still be on its way when the webhook comes.
const IMAGE_LABEL = '🖼️ Görsel gönderdi';
// TryPost stores at most 4 images per item; Echo never sends more.
const MAX_IMAGES = 4;
// A quote-reply asking for an item's whole text (never a reply draft).
export const FULL_TEXT = /^\s*(tamam[ıiİ]|tümü|heps[iİ]|devam[ıiİ]|full)\s*$/i;

/**
 * The bodies of the notification templates (deploy/oracle/create-templates.sh):
 * {{1}} platform, {{2}} kind, {{3}} "@author: text". The {{3}} limit is
 * computed from the longest configured one, so the rendered body stays within
 * BODY_LIMIT; a template not listed here counts as the longest one listed.
 */
export const INBOX_TEMPLATE_BODIES = {
    yeni_etkilesim: '📥 {{1}} üzerinde yeni bir {{2}} var:\n"{{3}}"\n\nCevaplamak ya da okundu olarak işaretlemek için aşağıdaki butonları kullanabilirsin.',
    yeni_etkilesim_bilgi: '📥 {{1}} üzerinde yeni bir {{2}} var:\n"{{3}}"\n\nAyrıntılar TryPost panelinde.',
    etkilesim_bildirimi:
        '📥 Ekibinin yönettiği {{1}} hesabına yeni bir {{2}} geldi.\n\nGelen içerik:\n"{{3}}"\n\nBu bildirimi hesabın gelen kutusunu yöneten ekipte olduğun için alıyorsun. Cevaplamak, cevabı Hermes\'e bırakmak ya da okundu olarak işaretlemek için aşağıdaki butonları kullanabilirsin.',
    etkilesim_bildirimi_bilgi:
        '📥 Ekibinin yönettiği {{1}} hesabına yeni bir {{2}} geldi.\n\nGelen içerik:\n"{{3}}"\n\nBu bilgilendirmeyi hesabın gelen kutusunu takip eden ekipte olduğun için alıyorsun. İnceledikten sonra okundu olarak işaretlemek için aşağıdaki butonu kullanabilirsin.',
};
const fixedLength = (body) => body.replace(/\{\{\d+\}\}/g, '').length;
const LONGEST_FIXED = Math.max(...Object.values(INBOX_TEMPLATE_BODIES).map(fixedLength));

/** The longest {{3}} the given templates take for an item whose {{1}} and {{2}} are `platformText` and `kindText`. */
export function templateParamLimit(templateNames, platformText, kindText) {
    const fixed = Math.max(0, ...templateNames.filter(Boolean).map((name) => (INBOX_TEMPLATE_BODIES[name] ? fixedLength(INBOX_TEMPLATE_BODIES[name]) : LONGEST_FIXED)));
    return Math.min(TEMPLATE_PARAM_MAX, BODY_LIMIT - BODY_MARGIN - fixed - String(platformText).length - String(kindText).length);
}

/** Splits a text message into parts of at most `limit` characters, at a line break or space near the end when there is one. */
export function chunkText(text, limit = TEXT_LIMIT) {
    const parts = [];
    let rest = String(text);
    while (rest.length > limit) {
        let cut = Math.max(rest.lastIndexOf('\n', limit), rest.lastIndexOf(' ', limit));
        if (cut < limit * 0.8) cut = limit;
        // Never between the two halves of an emoji.
        if (cut === limit && /[\uD800-\uDBFF]/.test(rest[cut - 1])) cut -= 1;
        parts.push(rest.slice(0, cut).trimEnd());
        rest = rest.slice(cut).replace(/^[ \n]/, '');
    }
    parts.push(rest);
    return parts;
}

// Turkish suffixes: the locative after a clock time ("01:06’da": by how the last number is said) and the genitive.
const ONES_LOCATIVE = ['da', 'de', 'de', 'te', 'te', 'te', 'da', 'de', 'de', 'da'];
const TENS_LOCATIVE = { 1: 'da', 2: 'de', 3: 'da', 4: 'ta', 5: 'de' };
const locative = (number) => (number % 10 || number === 0 ? ONES_LOCATIVE[number % 10] : TENS_LOCATIVE[number / 10]);
const VOWELS = 'aıoueiöü';
/** "@ali" -> "@ali’nin", "Ayşe Kaya" -> "Ayşe Kaya’nın" (vowel harmony on the last vowel). */
export function genitive(word) {
    const letters = [...String(word).toLocaleLowerCase('tr')];
    const vowel = letters.findLast((letter) => VOWELS.includes(letter));
    const suffix = { a: 'ın', ı: 'ın', o: 'un', u: 'un', e: 'in', i: 'in', ö: 'ün', ü: 'ün' }[vowel] ?? 'in';
    return `${word}’${VOWELS.includes(letters.at(-1)) ? 'n' : ''}${suffix}`;
}

/**
 * The idempotency key of one reply, sent as `request_id` to
 * POST /inbox/items/{id}/replies: derived from the WhatsApp message id of the
 * typed draft, so every retry and every tap of "Gönder" on that draft sends
 * the same key, and TryPost answers a repeat with the same result.
 */
export function replyRequestId(projectId, waMessageId) {
    return `${ECHO_REQUEST_PREFIX}${createHash('sha256').update(`${projectId}\u0000${waMessageId}`).digest('hex').slice(0, 32)}`;
}

/**
 * The social inbox of a TryPost project: TryPost's `inbox.item_received`
 * webhooks become WhatsApp notifications with "Cevapla" / "Hermes'e bırak" /
 * "Okundu"; a reply is shown back for confirmation ("Gönder" / "Düzenle" /
 * "İptal") before it is sent through TryPost's replies API.
 *
 * Outbox kinds (all carry the item snapshot in message.item, or message.items
 * for a digest): 'inbox' (notification), 'inbox_digest', 'inbox_confirm' (a
 * draft waiting for "Gönder"), 'inbox_note' (an answer with an "Okundu" button
 * or a long draft's text), 'inbox_failed' (TryPost could not send a reply:
 * "Düzenle" / "Okundu"). The outbox row is the link from a WhatsApp message
 * (button or quote-reply) back to the item, as for approval requests.
 *
 * Long texts: the notification's interactive body is filled up to Meta's 1024
 * characters (the other lines first, the text gets what is left); a cut text
 * ends with "…" and the line "Mesajın tamamı için bu bildirime “tamamı” yaz.".
 * The template's {{3}} ("@author: text") is cut to templateParamLimit (at most
 * 600, so the longest configured template body stays within 1024). A quoted
 * "tamamı" (tümü / hepsi / devamı / full) on a notification, its template or a
 * note sends the whole text as plain text (parts of at most 4096), to repliers
 * and read-only recipients alike; it is never a reply draft, and an open
 * "Cevapla" session stays open. "Cevapla" shows the whole text too (its prompt
 * is a text message). The parts are chained with `message.after`: each waits
 * for the one before it (a retried part is never overtaken), a part that
 * failed for good drops the rest, and the photos come after the last part.
 *
 * "Tamamını gör": reply buttons are capped at 3, so repliers keep Cevapla /
 * Hermes'e bırak / Okundu (Cevapla shows the whole text). A read-only
 * recipient's in-window notification whose text was cut or that has a photo
 * gets "Okundu" and "Tamamını gör" (ib_full), which does what a quoted
 * "tamamı" does and does not mark the item read. The approved templates' buttons
 * are fixed (template.buttons keeps the read-only template at "Okundu"): when a
 * read-only recipient presses that "Okundu" on a template whose {{3}} was cut or
 * whose item has a photo, the item is marked read and they are told once (per
 * item and person) "Mesajın tamamını görmek istersen bu bildirime “tamamı”
 * yaz."; the press opened their window, so it is free.
 *
 * Photos: TryPost's item carries `media` (images as signed URLs). Inside the window each image
 * follows its notification as a WhatsApp image message, a reply to it ("📷 @ali gönderdi",
 * kind 'inbox_media', sent once the notification is out). A template cannot carry them, so the
 * notification of an item with a photo says "Görseli ve mesajın tamamını görmek için bu bildirime
 * “tamamı” yaz."; "tamamı" sends the text and the images (read again from TryPost, which may have
 * stored the photo after the webhook), and "Cevapla" sends the images the notification did not.
 * "Hermes’e bırak" lists them as "Görsel: <url>" lines.
 *
 * Who is notified (recipients) and who may reply (canReply: `inbox.repliers`,
 * by default the approvers) are separate. Others get "Okundu" only (and
 * "Tamamını gör", see above), and their reply presses and typed replies are
 * refused on the server side.
 *
 * Only a reply TryPost reports as `sent` is told as sent. `sending`/`pending`
 * keeps the decision open and is re-checked on the worker's passes by
 * replaying the POST with the same request_id, until `sent` or `failed`
 * (bounded); `failed` is reported with "Düzenle".
 *
 * Several people get every item: "Cevapla" and a typed draft read the item
 * from TryPost first, and a reply already sent from anywhere (Echo, Hermes,
 * the panel) is shown ("Not: Yasir 01:06’da cevap verdi: …") and turns
 * "Gönder" into "Yine de gönder". Once a reply is `sent`, the others who got
 * the item's notification are told, inside their 24-hour window only
 * (announceReply). A reply sent through Echo is told by sent(); one sent by
 * Hermes or from the panel comes as TryPost's `inbox.reply_sent` webhook
 * (handleReplySent), with the member it is credited to (`sent_by`, matched to
 * a person by members[].userId) and `via`. Both paths key the announcement by
 * the reply's request_id, so a reply is told once whichever comes first; a
 * webhook for a reply Echo made (an `echo-ib-` request_id) is told for the
 * person who pressed "Gönder" on that draft, never for TryPost's API user.
 *
 * TryPost checks again at send time, under a lock: "Yine de gönder" carries
 * the shown reply's id as `acknowledged_reply_id`; a reply the person did not
 * see answers 409 `already_replied` (the draft is closed and a new
 * confirmation "⚠️ Bu arada X cevap verdi" offers "Yine de gönder" with a new
 * request_id and that reply acknowledged), one being sent right now 409
 * `reply_in_progress` (the draft moves to a "Tekrar dene" message, same
 * request_id, since TryPost stored nothing).
 */
export function createInbox({ project, api, names, timeZone, platformName, decisionState, recipients, canReply, memberByUserId = () => null }) {
    const settings = project.inbox ?? { enabled: false };
    const windowMs = (settings.digestWindowSec ?? 120) * 1000;
    const threshold = settings.digestThreshold ?? 5;

    const toTime = (value) => (value ? Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${String(value).replace(' ', 'T')}Z`) : NaN);
    const flat = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
    const excerpt = (text, length) => {
        const value = flat(text);
        if (!value) return '(metin yok)';
        return value.length > length ? `${value.slice(0, length - 1)}…` : value;
    };
    /** The text as written (line breaks kept), cut to `length` with "…". */
    const clip = (text, length) => {
        const value = String(text ?? '').trim();
        return value.length > length ? `${value.slice(0, length - 1).trimEnd()}…` : value;
    };
    const platform = (item) => platformName(item.platform) ?? item.platform ?? 'Sosyal medya';
    const kindWord = (item) => (item.kind === 'message' ? 'mesaj' : item.kind === 'comment' ? 'yorum' : 'etkileşim');
    const label = (item) => `${platform(item)} ${item.kind === 'message' ? 'mesajı' : item.kind === 'comment' ? 'yorumu' : 'etkileşimi'}`;
    const who = (item) => {
        const handle = String(item.author?.handle ?? '').trim().replace(/^@/, '');
        return handle ? `@${handle}` : item.author?.name || 'Biri';
    };
    const when = (value) =>
        new Intl.DateTimeFormat('tr-TR', { timeZone, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(toTime(value)));
    const accusative = (item) => `${platform(item)} ${item.kind === 'message' ? 'mesajını' : item.kind === 'comment' ? 'yorumunu' : 'etkileşimini'}`;
    const windowClosed = (item, now) => Boolean(item.reply_window_ends_at) && toTime(item.reply_window_ends_at) <= now;
    // The item without its thread and replies (TryPost's detail), as kept in outbox rows.
    const slim = ({ thread, replies, ...rest }) => rest;
    const itemPath = (item) => `/inbox/items/${encodeURIComponent(String(item.id))}`;
    /** The item's images TryPost holds (`media[]`, type image, a signed URL), at most MAX_IMAGES. */
    const imagesOf = (item) =>
        (Array.isArray(item?.media) ? item.media : [])
            .filter((media) => media?.type === 'image' && media.hosted !== false && /^https:\/\//i.test(String(media.url ?? '')))
            .slice(0, MAX_IMAGES);
    const hasPhoto = (item) => imagesOf(item).length > 0 || String(item?.text ?? '').includes(IMAGE_LABEL);

    /**
     * Sends each image as a WhatsApp image message ("📷 @ali gönderdi"), inside the 24-hour window
     * only. `after`: the outbox id of the notification they follow (sent as replies to it once it is
     * out; left out when it never went out); `replyTo`: a WhatsApp message id to answer instead.
     * One message per image and dedupe key. Echo sends them by link (TryPost's signed URL), then
     * uploaded when Meta cannot fetch it (131052/131053), then as a note without the image.
     */
    function queueImages(echo, person, item, images, { after = null, replyTo = null, key }) {
        images.forEach((image, index) => {
            const count = images.length > 1 ? ` (${index + 1}/${images.length})` : '';
            echo.enqueue({
                project: project.id,
                itemId: String(item.id),
                kind: 'inbox_media',
                person,
                message: {
                    text: `📷 ${who(item)} gönderdi${count}`,
                    media: { type: 'image', url: String(image.url) },
                    withoutMedia: `📷 ${who(item)} bir görsel gönderdi${count}; WhatsApp’a aktarılamadı, TryPost panelinden bakabilirsin.`,
                    item: slim(item),
                    ...(after ? { after } : {}),
                    ...(replyTo ? { replyTo } : {}),
                    onlyInWindow: true,
                },
                dedupeKey: `${key}:${index}`,
            });
        });
    }
    /** The dedupe key prefix of the images queued with a person's notification of an item. */
    const notificationImagesKey = (item, person) => `${project.id}:inbox-media:${item.id}:${person.id}`;

    /** "01:06’da" (with the day when it is not today), in the project's time zone. */
    function atTime(ms, now) {
        const hm = new Intl.DateTimeFormat('tr-TR', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));
        const [hour, minute] = hm.split(':').map(Number);
        const day = (value) => new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short' }).format(new Date(value));
        const date = day(ms) === day(now) ? '' : `${new Intl.DateTimeFormat('tr-TR', { timeZone, day: 'numeric', month: 'long' }).format(new Date(ms))} `;
        return `${date}${hm}’${locative(minute || hour)}`;
    }

    /** Fetches the item from TryPost: { item } (merged over the snapshot), { item, stale: true } when TryPost could not answer, { gone: true } on 404. */
    async function fetchCurrent(item) {
        try {
            const json = await api('GET', itemPath(item));
            return { item: { ...item, ...(json?.data ?? json ?? {}) } };
        } catch (error) {
            if (error.status === 404) return { gone: true, item };
            return { item, stale: true };
        }
    }

    /**
     * The last reply already sent to the item, from anywhere (Echo, Hermes, the panel): TryPost's
     * `replies` when it gave them, else what went through Echo. { name, at, text } or null. The
     * name is the reply's author when TryPost gives one, else the person who sent the same text
     * through Echo, else "biri".
     */
    function previousReply(echo, item, current) {
        const drafts = echo.store.itemSentDrafts(project.id, item.id);
        if (Array.isArray(current?.replies)) {
            const last = current.replies.filter((reply) => reply?.status === 'sent').at(-1);
            if (!last) return null;
            const text = String(last.text ?? '');
            const match = drafts.findLast((draft) => draft.draft.trim() === text.trim());
            const at = toTime(last.sent_at ?? last.created_at);
            return {
                id: last.id ?? null,
                name: replierName(echo, item, last) ?? 'biri',
                at: Number.isNaN(at) ? (match?.at ?? null) : at,
                text,
            };
        }
        const row = echo.store.socialItem(project.id, item.id);
        if (!row?.replied_by) return null;
        return { name: row.replied_by, at: row.replied_at, text: drafts.at(-1)?.draft ?? null };
    }

    /**
     * Who sent a reply TryPost lists: the person who sent the same text through Echo (TryPost
     * only knows Echo's API key user), else the author TryPost names, else null.
     */
    function replierName(echo, item, reply) {
        const text = String(reply?.text ?? '').trim();
        const match = text ? echo.store.itemReplyDrafts(project.id, item.id).findLast((draft) => draft.draft.trim() === text) : null;
        const echoName = match ? echo.personByPhone(match.phone)?.name : null;
        if (echoName) return echoName;
        const author = [reply?.author?.name, reply?.user?.name, reply?.sent_by?.name].find((name) => typeof name === 'string' && name.trim());
        return author?.trim() ?? null;
    }

    const replyNote = (previous, now) =>
        `Not: ${previous.name} ${previous.at ? `${atTime(previous.at, now)} ` : 'bu etkileşime zaten '}cevap verdi${previous.text ? `: “${excerpt(previous.text, 120)}”` : '.'}`;

    function inQuietHours(now) {
        if (!settings.quietHours) return false;
        const minutes = Number(
            new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
                .format(new Date(now))
                .split(':')
                .reduce((hours, mins) => Number(hours) * 60 + Number(mins)),
        );
        const start = minutesOf(settings.quietHours.start);
        const end = minutesOf(settings.quietHours.end);
        return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
    }

    const notifyButtons = [
        { action: 'ib_reply', title: 'Cevapla' },
        { action: 'ib_hermes', title: 'Hermes’e bırak' },
        { action: 'ib_read', title: 'Okundu' },
    ];
    const fullButton = { action: 'ib_full', title: 'Tamamını gör' };

    /**
     * The notification of one item, inside the window (interactive) and outside it (template).
     * The interactive body is built without the text first; the text gets the room left under
     * BODY_LIMIT, and a cut text ends with "…" and the "tamamı" hint. The template's {{3}} is cut
     * by templateParamLimit (one line, as Meta wants its parameters; WhatsApp shows the cut).
     */
    function itemMessage(item, replier) {
        const head = `📥 *${label(item)}* — ${who(item)}: “`;
        const details = [];
        if (item.post) details.push(`Gönderi: “${excerpt(item.post.excerpt, 80)}”`);
        if (item.reply_window_ends_at) details.push(`Cevap süresi: ${when(item.reply_window_ends_at)}’e kadar`);
        if (item.can_reply === false) details.push('Bu etkileşime buradan cevap verilemiyor.');
        if (item.permalink) details.push(`🔗 ${item.permalink}`);
        const hints = replier && item.can_reply !== false ? ['Cevap yazmak için bu mesajı yanıtlayabilirsin.'] : [];
        const photo = hasPhoto(item);
        const body = (text, cut) => {
            const tail = photo ? [MEDIA_HINT, ...hints] : cut ? [FULL_HINT, ...hints] : hints;
            return [`${head}${text}”`, ...details, ...(tail.length ? ['', ...tail] : [])].join('\n');
        };
        const room = (cut) => BODY_LIMIT - BODY_MARGIN - body('', cut).length;
        const cut = flat(item.text).length > room(false);
        const text = body(excerpt(item.text, Math.max(room(cut), 60)), cut);
        // Template body: {{1}} platform, {{2}} kind (yorum / mesaj), {{3}} "@author: text"
        const name = replier ? names.inbox : names.inboxReadOnly;
        const author = flat(who(item));
        const paramLimit = templateParamLimit([names.inbox, names.inboxReadOnly], platform(item), kindWord(item));
        const param = `${author}: ${excerpt(item.text, Math.max(paramLimit - author.length - 2, 40))}`;
        const readButtons = notifyButtons.filter((button) => button.action === 'ib_read');
        // Read-only: "Tamamını gör" when the interactive text was cut or there is a photo; the template keeps its one button.
        const offerFull = !replier && (cut || photo);
        const buttons = replier ? notifyButtons : offerFull ? [...readButtons, fullButton] : readButtons;
        const template = name
            ? {
                  name,
                  language: names.language,
                  params: [flat(platform(item)), kindWord(item), param],
                  ...(offerFull ? { buttons: readButtons } : {}),
              }
            : null;
        // Whether the template's {{3}} was cut or the item has a photo (a template press of "Okundu" then hints at "tamamı").
        const templateMore = photo || flat(item.text).length > Math.max(paramLimit - author.length - 2, 40);
        return { message: { text, buttons, item, ...(templateMore ? { templateMore: true } : {}) }, template };
    }

    function digestMessage(items, replier) {
        const lines = [`📥 *${items.length} yeni etkileşim var*`];
        for (const item of items.slice(0, DIGEST_LINES)) lines.push(`• ${label(item)} — ${who(item)}: “${excerpt(item.text, 60)}”`);
        if (items.length > DIGEST_LINES) lines.push(`… ve ${items.length - DIGEST_LINES} tane daha`);
        lines.push('', replier ? 'Hermes’e bırakırsan cevap gerekenler için taslak hazırlar; tek tek panelden de bakabilirsin.' : 'Ayrıntılar panelde.');
        const counts = new Map();
        for (const item of items) counts.set(platform(item), (counts.get(platform(item)) ?? 0) + 1);
        const channels = [...counts].map(([name, count]) => `${name} (${count})`).join(', ');
        // Template body: {{1}} count, {{2}} channels with counts
        const name = replier ? names.inboxDigest : names.inboxDigestReadOnly;
        const template = name ? { name, language: names.language, params: [String(items.length), channels] } : null;
        const buttons = [
            ...(replier ? [{ action: 'ib_all_hermes', title: 'Hermes’e bırak' }] : []),
            { action: 'ib_all_read', title: 'Hepsi okundu' },
        ];
        return { message: { text: lines.join('\n'), buttons, items }, template };
    }

    /** One notification per recipient, followed by the item's images (inside the window). */
    function queueItem(echo, item) {
        const images = imagesOf(item);
        for (const member of recipients()) {
            const { message, template } = itemMessage(item, canReply(member.person));
            const id = echo.enqueue({
                project: project.id,
                itemId: String(item.id),
                kind: 'inbox',
                person: member.person,
                message,
                template,
                dedupeKey: `${project.id}:inbox:${item.id}:${member.person.id}`,
            });
            if (id && images.length) queueImages(echo, member.person, item, images, { after: id, key: notificationImagesKey(item, member.person) });
        }
    }

    function queueDigest(echo, items) {
        const key = createHash('sha256').update(items.map((item) => String(item.id)).join('\u0000')).digest('hex').slice(0, 16);
        for (const member of recipients()) {
            const { message, template } = digestMessage(items, canReply(member.person));
            echo.enqueue({
                project: project.id,
                itemId: `digest:${key}`,
                kind: 'inbox_digest',
                person: member.person,
                message,
                template,
                dedupeKey: `${project.id}:inbox-digest:${key}:${member.person.id}`,
            });
        }
    }

    /** An answer about an item with an "Okundu" button (it cannot be replied to, the window closed, ...). */
    function offerRead(echo, person, item, text, messageId, more = false) {
        // When the notification could not show it all (a template cut it, or it has photos), "Tamamını gör" too.
        const buttons = [{ action: 'ib_read', title: 'Okundu' }, ...(more ? [{ action: 'ib_full', title: 'Tamamını gör' }] : [])];
        echo.enqueue({
            project: project.id,
            itemId: String(item.id),
            kind: 'inbox_note',
            person,
            message: { text, buttons, item, replyTo: messageId, onlyInWindow: true },
            dedupeKey: `${project.id}:inbox-note:${messageId}`,
        });
    }

    const explain = (error) => {
        if (error.status === 403) return 'Bu işlem için TryPost yetkim yok, yöneticiye haber ver.';
        if (error.status === 404) return 'Bu etkileşim TryPost’ta bulunamadı, silinmiş olabilir.';
        return 'İşlem TryPost’a iletilemedi; lütfen paneli kullan.';
    };
    const giveUp = (error) => {
        error.retryable = Boolean(error.retryable);
        error.userMessage ??= explain(error);
        return error;
    };

    /** POST .../read for each item not yet done (kept in progress, so a retry skips them). */
    async function markRead(items, progress) {
        progress.read ??= [];
        for (const item of items) {
            if (progress.read.includes(String(item.id))) continue;
            try {
                await api('POST', `${itemPath(item)}/read`, {});
            } catch (error) {
                // Gone: nothing left to mark.
                if (error.status !== 404 || items.length === 1) throw giveUp(error);
            }
            progress.read.push(String(item.id));
        }
    }

    function hermesText(items) {
        const describe = (item) =>
            [
                `Kanal: ${platform(item)} · ${kindWord(item)}`,
                `Kimden: ${[item.author?.name, item.author?.handle ? `@${String(item.author.handle).replace(/^@/, '')}` : null].filter(Boolean).join(' ') || 'bilinmiyor'}`,
                `Metin: “${excerpt(item.text, 1000)}”`,
                // The photos as TryPost's signed URLs (about 7 days), one line each: Hermes reads them as text.
                ...imagesOf(item).map((image) => `Görsel: ${image.url}`),
                ...(item.post ? [`Gönderi: “${excerpt(item.post.excerpt, 200)}”`] : []),
                ...(item.permalink ? [`Bağlantı: ${item.permalink}`] : []),
                item.can_reply === false
                    ? 'Cevap: buradan cevap verilemiyor'
                    : item.reply_window_ends_at
                      ? `Cevap süresi: ${when(item.reply_window_ends_at)}’e kadar`
                      : 'Cevap süresi: sınır yok',
                `inbox_item_id: ${item.id}`,
            ].join('\n');
        if (items.length === 1) {
            const item = items[0];
            return [
                `[Echo · Gelen kutusu] Bu ${kindWord(item)}a cevap taslağı hazırla ve göndermek için onayıma sun; onaylamadan gönderme.`,
                '',
                describe(item),
            ].join('\n');
        }
        return [
            `[Echo · Gelen kutusu] ${items.length} yeni etkileşim var. Hangilerine cevap gerektiğini söyle ve onlar için cevap taslakları hazırlayıp her birini ayrı ayrı onayıma sun; onaylamadan hiçbirini gönderme.`,
            ...items.map((item, index) => `\n${index + 1})\n${describe(item)}`),
        ].join('\n');
    }

    async function toHermes(echo, person, items, messageId, progress, say) {
        if (!echo.hasAssistant()) return say('Hermes bağlı değil; cevabı panelden yazabilir ya da "Cevapla"yı kullanabilirsin.');
        if (!echo.assistantAllowed(person)) return say('Asistanı kullanma yetkin yok; onay/görüş mesajları çalışmaya devam ediyor.');
        if (!progress.forwarded) {
            try {
                await echo.forwardToAssistant(person, hermesText(items), `${messageId}.inbox`);
            } catch (error) {
                error.userMessage = 'Hermes’e iletemedim; lütfen biraz sonra tekrar dene.';
                throw giveUp(error);
            }
            progress.forwarded = true;
        }
        say(items.length === 1 ? '🤖 Hermes’e ilettim; taslağı hazırlayınca sana gösterecek.' : '🤖 Hermes’e ilettim; etkileşimlere bakıp taslakları sana gösterecek.', true);
    }

    /** Sends the draft of an 'inbox_confirm' row, once per draft (decisions table + request_id). */
    async function send(echo, person, row, messageId, say) {
        const store = echo.store;
        const item = row.message.item;
        const current = decisionState(echo, row, person, messageId);
        // 'done' (this tap applied it) is answered by sent(); a retry of the tap only repeats the dedup-keyed answer.
        // A tap that closed the draft (someone else replied, or is replying) queued its own message already.
        if (current.state === 'done') return ['conflict', 'busy'].includes(current.decision.action) ? undefined : say('✅ Cevabın gönderildi.', true);
        if (current.state === 'busy') return say('⏳ Cevabın gönderiliyor.');
        if (current.state === 'taken') {
            const action = current.decision.action;
            if (action === 'cancel') return say('Bu taslağı iptal etmiştin; yeni bir cevap için bildirimi yanıtla.');
            if (action === 'replaced') return say('Bu taslağın yerine yenisini yazdın; son taslaktaki "Gönder"e bas.');
            if (action === 'failed') return say('Bu cevap gönderilemedi; metni değiştirip yeniden denemek için "Düzenle"ye bas.');
            if (action === 'conflict') return say('Bu taslak gönderilmedi: bu arada başka biri cevap verdi. Yine de göndermek için son mesajdaki "Yine de gönder"e bas.');
            if (action === 'busy') return say('Bu taslak için son mesajdaki "Tekrar dene"ye bas.');
            return say('Bu cevap zaten gönderildi.');
        }
        if (current.state === 'fresh') {
            if (!store.startDecision(row.id, person.phone, 'send', messageId, row.message.requestId)) return say('Bu cevap zaten gönderiliyor.');
        }
        let result;
        try {
            result = await api('POST', `${itemPath(item)}/replies`, replyBody(row));
        } catch (error) {
            // A temporary error keeps the started decision: the retry sends the same request_id.
            if (error.retryable) throw giveUp(error);
            store.undecide(row.id, person.phone, messageId);
            if (error.status === 409) {
                const body = error.body && typeof error.body === 'object' ? error.body : {};
                if (body.code === 'already_replied') return reconfirm(echo, person, row, messageId, 'conflict', body.reply);
                if (body.code === 'reply_in_progress') return reconfirm(echo, person, row, messageId, 'busy', body.reply);
                offerRead(echo, person, item, '⌛ Bu etkileşimin cevap süresi dolmuş; cevabın gönderilemedi.', messageId);
                return;
            }
            if (error.status === 422) {
                const body = error.body && typeof error.body === 'object' ? error.body : {};
                const reason = body.errors?.text?.[0] ?? body.message ?? 'metin kabul edilmedi';
                return say(`Cevabın gönderilemedi: ${String(reason).slice(0, 300)}\nMetni değiştirmek için "Düzenle"ye bas.`);
            }
            throw giveUp(error);
        }
        const reply = result?.data ?? result ?? {};
        const status = String(reply.status ?? '');
        if (status === 'sent') {
            store.replyCheckDone(row.id, person.phone);
            return sent(echo, person, row, messageId);
        }
        if (status === 'failed') return failed(echo, person, row, reply, messageId);
        // Accepted, not sent yet: the decision stays open and the worker checks again with the same request_id.
        store.checkReply(row.id, person.phone, project.id, CHECK_BACKOFF_MS[0]);
        say('⏳ Gönderiliyor… Gönderilince haber vereceğim.', true);
    }

    /** The replies POST of a draft: the acknowledged reply only when the person chose "Yine de gönder". */
    const replyBody = (row) => ({
        text: row.message.draft,
        request_id: row.message.requestId,
        ...(row.message.acknowledgedReplyId ? { acknowledged_reply_id: row.message.acknowledgedReplyId } : {}),
    });

    /**
     * TryPost refused the draft because of another reply (409): 'conflict' (already_replied, the
     * person had not seen it) or 'busy' (reply_in_progress). In one transaction, the draft is
     * closed (its "Gönder" no longer sends) and a new confirmation for the same text is queued:
     * "Yine de gönder" with that reply acknowledged under a new request_id derived from the new
     * message, or "Tekrar dene" with the same request_id (TryPost stored nothing). Both are keyed
     * by the draft, so a retry of the tap queues nothing new.
     */
    function reconfirm(echo, person, row, messageId, reason, other) {
        const store = echo.store;
        const item = row.message.item;
        const name = replierName(echo, item, other);
        const conflict = reason === 'conflict';
        const dedupeKey = conflict
            ? `${project.id}:inbox-conflict:${row.id}:${person.phone}:${other?.id ?? ''}`
            : `${project.id}:inbox-busy:${row.id}:${person.phone}`;
        const text = conflict
            ? [
                  `⚠️ Bu arada ${name ?? 'biri'} cevap verdi${other?.text ? `: “${excerpt(other.text, 300)}”` : '.'}`,
                  'Senin cevabın gönderilmedi. Yine de göndereyim mi?',
                  '',
                  excerpt(row.message.draft, 500),
              ].join('\n')
            : `⏳ ${name ?? 'Biri'} şu an cevap gönderiyor; birkaç saniye sonra tekrar dene.`;
        store.transaction(() => {
            store.startDecision(row.id, person.phone, reason, messageId);
            store.applyDecision(row.id, person.phone);
            echo.enqueue({
                project: project.id,
                itemId: String(item.id),
                kind: 'inbox_confirm',
                person,
                message: {
                    text,
                    buttons: conflict
                        ? [
                              { action: 'ib_send', title: 'Yine de gönder' },
                              { action: 'ib_cancel', title: 'İptal' },
                          ]
                        : [{ action: 'ib_send', title: 'Tekrar dene' }],
                    item,
                    draft: row.message.draft,
                    answered: conflict || Boolean(row.message.answered),
                    ...(conflict
                        ? other?.id
                            ? { acknowledgedReplyId: String(other.id) }
                            : {}
                        : row.message.acknowledgedReplyId
                          ? { acknowledgedReplyId: row.message.acknowledgedReplyId }
                          : {}),
                    requestId: conflict ? replyRequestId(project.id, dedupeKey) : row.message.requestId,
                    replyTo: messageId,
                    onlyInWindow: true,
                },
                dedupeKey,
            });
        });
    }

    function sent(echo, person, row, messageId) {
        const item = row.message.item;
        echo.store.applyDecision(row.id, person.phone);
        echo.store.socialReplied(project.id, item.id, person.name);
        echo.reply(person, `✅ Cevabın gönderildi (${label(item)}, ${who(item)}).`, messageId, project.id, row.id, `${project.id}:inbox-sent:${row.id}:${person.phone}`);
        announceReply(echo, item, { replierName: person.name, replierPhone: person.phone, text: row.message.draft, replyKey: replyKeyOf(row) });
    }

    /** One key per reply, shared by sent() and the `inbox.reply_sent` webhook: the draft's request_id. */
    const replyKeyOf = (row) => String(row.message.requestId ?? `outbox-${row.id}`);

    /**
     * Tells everyone else who was notified of the item that it was answered, as a reply to their
     * notification. Only inside their 24-hour window (no template is paid for this). `replierPhone`
     * (null: nobody) is left out. Keyed by `replyKey` per person, so the same reply told again (by
     * the other path, or a retried webhook) queues nothing.
     */
    function announceReply(echo, item, { replierName, replierPhone = null, text, replyKey }) {
        const notified = new Map(echo.store.itemNotified(project.id, item.id).map((entry) => [entry.recipient, entry.wa_message_id]));
        // Sent in a digest: everyone who gets the inbox saw it there.
        if (echo.store.socialItem(project.id, item.id)?.state === 'digested') {
            for (const member of recipients()) if (!notified.has(member.person.phone)) notified.set(member.person.phone, null);
        }
        const author = who(item) === 'Biri' ? 'birinin' : genitive(who(item));
        const body = `✅ ${replierName}, ${author} ${accusative(item)} cevapladı: “${excerpt(text, 300)}”`;
        for (const [phone, waId] of notified) {
            if (replierPhone && phone === replierPhone) continue;
            const other = echo.personByPhone(phone);
            if (!other) continue;
            echo.enqueue({
                project: project.id,
                itemId: String(item.id),
                kind: 'inbox_note',
                person: other,
                message: { text: body, item, ...(waId ? { replyTo: waId } : {}), onlyInWindow: true },
                dedupeKey: `${project.id}:inbox-replied:${replyKey}:${phone}`,
            });
        }
    }

    /**
     * TryPost's `inbox.reply_sent`: a reply went out (Echo, Hermes or the panel). A reply Echo made
     * is told for the person whose draft it was (sent() tells it too, under the same key; whichever
     * comes first queues the messages). Any other reply is told for the member TryPost credits
     * (`sent_by`, matched by members[].userId and left out of the recipients), else by the name
     * TryPost gives and nobody left out; an agent's reply reads "<name> (Hermes ile)".
     */
    function handleReplySent(event, echo) {
        const data = event.data ?? {};
        const reply = data.reply ?? {};
        const store = echo.store;
        if (!data.item?.id || !(reply.request_id || reply.id)) {
            echo.log('warn', `inbox.reply_sent of ${project.id} without an item or reply id`);
            return;
        }
        const item = store.socialItem(project.id, data.item.id)?.item ?? slim(data.item);
        const requestId = reply.request_id ? String(reply.request_id) : null;
        const replyKey = requestId ?? `reply-${reply.id}`;
        if ((requestId && requestId.startsWith(ECHO_REQUEST_PREFIX)) || data.via === 'echo') {
            const draft = requestId ? store.itemReplyDrafts(project.id, item.id).findLast((entry) => entry.requestId === requestId) : null;
            const person = draft ? echo.personByPhone(draft.phone) : null;
            if (!person) {
                echo.log('info', `inbox.reply_sent of ${project.id}: Echo reply ${requestId ?? reply.id} has no draft here, left to sent()`);
                return;
            }
            store.transaction(() => {
                store.socialReplied(project.id, item.id, person.name);
                announceReply(echo, item, { replierName: person.name, replierPhone: person.phone, text: reply.text ?? draft.draft, replyKey });
            });
            return;
        }
        const member = data.sent_by?.id ? memberByUserId(String(data.sent_by.id)) : null;
        const name = member?.person.name ?? (String(data.sent_by?.name ?? '').trim() || 'Biri');
        store.transaction(() => {
            store.socialReplied(project.id, item.id, name);
            announceReply(echo, item, {
                replierName: data.via === 'agent' ? `${name} (Hermes ile)` : name,
                replierPhone: member?.person.phone ?? null,
                text: reply.text,
                replyKey,
            });
        });
    }

    /** TryPost could not send it: the draft is closed (its request_id would replay the failure); "Düzenle" starts a new one. */
    function failed(echo, person, row, reply, messageId) {
        const store = echo.store;
        const item = row.message.item;
        store.replyCheckDone(row.id, person.phone);
        store.undecideAny(row.id, person.phone);
        store.startDecision(row.id, person.phone, 'failed', messageId);
        store.applyDecision(row.id, person.phone);
        const reason = reply.error ?? reply.failure_reason ?? reply.message ?? null;
        echo.enqueue({
            project: project.id,
            itemId: String(item.id),
            kind: 'inbox_failed',
            person,
            message: {
                text: `❌ Cevabın gönderilemedi${reason ? `: ${String(reason).slice(0, 300)}` : '.'}\nMetni değiştirip yeniden denemek için "Düzenle"ye bas.`,
                buttons: [
                    { action: 'ib_edit', title: 'Düzenle' },
                    { action: 'ib_read', title: 'Okundu' },
                ],
                item,
                replyTo: messageId,
            },
            dedupeKey: `${project.id}:inbox-failed:${row.id}:${person.phone}`,
        });
    }

    /** Re-checks replies TryPost had not sent yet, replaying the POST with the same request_id. */
    async function checkReplies(echo) {
        const store = echo.store;
        for (const check of store.replyChecksDue(project.id)) {
            const row = store.outbox(check.outbox_id);
            const person = echo.personByPhone(check.phone);
            const decision = store.decision(check.outbox_id, check.phone);
            if (!row || !person || decision?.state !== 'started') {
                store.replyCheckDone(check.outbox_id, check.phone);
                continue;
            }
            const later = () => {
                const attempts = store.replyCheckLater(row.id, person.phone, CHECK_BACKOFF_MS[Math.min(check.attempts + 1, CHECK_BACKOFF_MS.length - 1)]);
                if (attempts < CHECK_BACKOFF_MS.length) return;
                // Given up: the decision stays started, so a new "Gönder" checks again with the same request_id.
                store.replyCheckDone(row.id, person.phone);
                echo.reply(person, 'Cevabın hâlâ gönderiliyor görünüyor; durumunu doğrulayamadım. Lütfen panelden kontrol et.', null, project.id, row.id, `${project.id}:inbox-unknown:${row.id}:${person.phone}`);
            };
            let reply;
            try {
                const result = await api('POST', `${itemPath(row.message.item)}/replies`, replyBody(row));
                reply = result?.data ?? result ?? {};
            } catch (error) {
                if (error.retryable) {
                    later();
                    continue;
                }
                reply = { status: 'failed', error: error.status === 409 ? 'cevap süresi dolmuş' : (error.body?.message ?? `TryPost ${error.status}`) };
            }
            if (reply.status === 'sent') {
                store.replyCheckDone(row.id, person.phone);
                sent(echo, person, row, decision.wa_message_id);
            } else if (reply.status === 'failed') {
                failed(echo, person, row, reply, decision.wa_message_id);
            } else {
                later();
            }
        }
    }

    /**
     * "tamamı" quoted on a notification (or its template, a draft, a note): the item's whole text as
     * plain text, in parts of at most TEXT_LIMIT, as a reply to the quoted message, each part after
     * the one before it and the photos after the last (`message.after`). Also "Tamamını gör". For repliers
     * and read-only recipients alike; never a reply draft. The text is the stored snapshot (the
     * notification row, then the social item), else TryPost's. The person just wrote, so the
     * window is open and the reply is free.
     */
    async function sendFullText(echo, person, row, messageId) {
        const key = (part) => `${project.id}:inbox-full:${messageId}:${part}`;
        const replyTo = row.wa_message_id ?? messageId;
        let item = row.message.item;
        if (!String(item.text ?? '').trim()) item = echo.store.socialItem(project.id, item.id)?.item ?? item;
        // TryPost's copy when the snapshot has no text, and for a photo: its image may have been
        // stored after the notification, and its signed URL is fresh.
        let current = null;
        if (!String(item.text ?? '').trim() || hasPhoto(item)) {
            const fetched = await fetchCurrent(item);
            if (!fetched.gone && !fetched.stale) current = fetched.item;
            if (!fetched.gone && !String(item.text ?? '').trim()) item = fetched.item;
        }
        const text = String(item.text ?? '').trim();
        if (!text) return echo.reply(person, 'Bu etkileşimin metni artık bulunamıyor.', replyTo, project.id, row.id, key(0));
        const parts = chunkText(`📄 Mesajın tamamı (${platform(item)}, ${who(item)}):\n“${text}”`);
        // Chained: each part follows the one before it (a dedupe hit, on a retry, finds the stored one).
        let previous = null;
        for (const [index, part] of parts.entries()) {
            const id = echo.enqueue({
                project: project.id,
                kind: 'reply',
                person,
                message: { text: part, replyTo, about: row.id, ...(previous ? { after: previous } : {}) },
                dedupeKey: key(index),
            });
            previous = id ?? echo.store.outboxByDedupe(key(index))?.id ?? previous;
        }
        const images = imagesOf(current).length ? imagesOf(current) : imagesOf(item);
        queueImages(echo, person, current ?? item, images, { after: previous, replyTo, key: key('image') });
    }

    return {
        enabled: Boolean(settings.enabled),

        /** TryPost's `inbox.reply_sent` (see handleReplySent). */
        async handleReplySent(event, echo) {
            if (!settings.enabled) {
                echo.log('info', `inbox of ${project.id} is off, reply ignored`);
                return;
            }
            handleReplySent(event, echo);
        },

        async handleEvent(event, echo) {
            const item = event.data?.item;
            if (!settings.enabled) {
                echo.log('info', `inbox of ${project.id} is off, item ignored`);
                return;
            }
            if (!item?.id) {
                echo.log('warn', `inbox event of ${project.id} without an item id`);
                return;
            }
            const store = echo.store;
            // One transaction: the item is recorded together with its notifications, so a crash leaves both or neither.
            store.transaction(() => {
                const now = store.now();
                const hold =
                    inQuietHours(now) || store.socialHeld(project.id).length > 0 || store.socialRecent(project.id, now - windowMs) >= threshold;
                if (!store.socialAdd(project.id, item, hold ? 'held' : 'notified')) return; // seen before
                if (!hold) queueItem(echo, item);
            });
        },

        /** Sends held items once the burst window (and quiet hours) are over: one alone, several as a digest. */
        async periodic(echo) {
            if (!settings.enabled) return;
            await checkReplies(echo);
            const store = echo.store;
            const held = store.socialHeld(project.id);
            if (!held.length) return;
            const now = store.now();
            if (inQuietHours(now) || now < held[0].received_at + windowMs) return;
            store.transaction(() => {
                const items = store.socialHeld(project.id);
                if (!items.length) return;
                if (items.length === 1) {
                    store.socialMark(project.id, items[0].item_id, 'notified');
                    queueItem(echo, items[0].item);
                    return;
                }
                for (const row of items) store.socialMark(project.id, row.item_id, 'digested');
                queueDigest(echo, items.map((row) => row.item));
            });
        },

        async handleAction({ echo, person, row, action, messageId, progress = {}, fromTemplate = false }) {
            const say = (text, final = false) => echo.reply(person, text, messageId, project.id, row.id, final ? `${project.id}:answer:${messageId}` : null);
            const item = row.message.item;
            const valid = {
                inbox: ['ib_reply', 'ib_hermes', 'ib_read', 'ib_full'],
                inbox_note: ['ib_read', 'ib_full'],
                inbox_confirm: ['ib_send', 'ib_edit', 'ib_cancel'],
                inbox_digest: ['ib_all_hermes', 'ib_all_read'],
                inbox_failed: ['ib_edit', 'ib_read'],
            };
            if (!valid[row.kind]?.includes(action)) return say('Bu buton artık geçerli değil.');
            // Checked on every press: a button sent before a role change (or forwarded) does not grant anything.
            if (REPLIER_ACTIONS.has(action) && !canReply(person)) return say(NO_PERMISSION);

            if (action === 'ib_reply') {
                // TryPost unreachable: the notification's copy is enough to ask for the text.
                const fetched = await fetchCurrent(item);
                if (fetched.gone) return say('Bu etkileşim artık bulunamadı; silinmiş olabilir.');
                const current = slim(fetched.item);
                const more = Boolean(row.message.templateMore) || imagesOf(fetched.item).length > 0;
                if (current.can_reply === false) return offerRead(echo, person, current, 'Bu etkileşime buradan cevap verilemiyor.', messageId, more);
                if (windowClosed(current, echo.store.now())) return offerRead(echo, person, current, '⌛ Bu etkileşimin cevap süresi dolmuş.', messageId, more);
                echo.store.setSession(person.phone, row.id, 'inbox_reply');
                const previous = previousReply(echo, item, fetched.item);
                // A text message: the whole text (line breaks kept) in the room left under PROMPT_LIMIT.
                const head = `✍️ Cevabını yaz: ${label(current)}, ${who(current)}:\n“`;
                const rest = [...(previous ? [replyNote(previous, echo.store.now())] : []), 'Göndermeden önce sana göstereceğim. Vazgeçmek için "iptal" yaz.'];
                const room = PROMPT_LIMIT - [`${head}”`, ...rest, FULL_HINT].join('\n').length;
                const whole = String(current.text ?? '').trim() || '(metin yok)';
                const cut = whole.length > room;
                say([`${head}${clip(whole, room)}”`, ...rest, ...(cut ? [FULL_HINT] : [])].join('\n'));
                // The photos, unless they already came with the notification (outside the window they did not).
                const images = imagesOf(fetched.item).filter((_, index) => {
                    const earlier = echo.store.outboxByDedupe(`${notificationImagesKey(item, person)}:${index}`);
                    return !['sent', 'delivered', 'read'].includes(earlier?.status);
                });
                queueImages(echo, person, current, images, { replyTo: row.wa_message_id ?? messageId, key: `${project.id}:inbox-media-reply:${item.id}:${person.id}` });
                return;
            }
            if (action === 'ib_hermes') return toHermes(echo, person, [item], messageId, progress, say);
            if (action === 'ib_all_hermes') return toHermes(echo, person, row.message.items ?? [], messageId, progress, say);
            // "Tamamını gör": what a quoted "tamamı" does; the item stays unread.
            if (action === 'ib_full') return sendFullText(echo, person, row, messageId);
            if (action === 'ib_read') {
                await markRead([item], progress);
                const ack = say('✓ Okundu olarak işaretlendi.', true) ?? echo.store.outboxByDedupe(`${project.id}:answer:${messageId}`)?.id;
                // A template has no "Tamamını gör": say once how to get the rest (the press opened the window).
                if (fromTemplate && row.kind === 'inbox' && row.message.templateMore) {
                    echo.enqueue({
                        project: project.id,
                        kind: 'reply',
                        person,
                        message: { text: TEMPLATE_FULL_HINT, replyTo: row.wa_message_id ?? messageId, about: row.id, ...(ack ? { after: ack } : {}) },
                        dedupeKey: `${project.id}:inbox-full-hint:${item.id}:${person.id}`,
                    });
                }
                return;
            }
            if (action === 'ib_all_read') {
                await markRead(row.message.items ?? [], progress);
                return say(`✓ ${(row.message.items ?? []).length} etkileşim okundu olarak işaretlendi.`, true);
            }
            if (action === 'ib_send') return send(echo, person, row, messageId, say);

            const decision = echo.store.decision(row.id, person.phone);
            if (decision?.action === 'send') return say(decision.state === 'applied' ? 'Bu cevap zaten gönderildi.' : '⏳ Cevabın gönderiliyor.');
            if (action === 'ib_edit') {
                echo.store.setSession(person.phone, row.id, 'inbox_reply');
                return say('Yeni cevabını yaz; göndermeden önce yine sana göstereceğim. Vazgeçmek için "iptal" yaz.');
            }
            // ib_cancel
            if (!decision) {
                echo.store.startDecision(row.id, person.phone, 'cancel', messageId);
                echo.store.applyDecision(row.id, person.phone);
            }
            if (echo.store.session(person.phone)?.outbox_id === row.id) echo.store.clearSession(person.phone);
            say('Tamam, cevap gönderilmedi.', true);
        },

        /**
         * A typed reply (in the "Cevapla" session, or a quote-reply to a notification or draft): shown back
         * for confirmation. A quoted "tamamı" asks for the item's whole text instead (sendFullText), for
         * anyone who got it, and leaves an open "Cevapla" session as it was.
         */
        async handleText({ echo, person, row, text, messageId, quoted = false }) {
            const say = (body) => echo.reply(person, body, messageId, project.id, row.id);
            if (quoted && FULL_TEXT.test(String(text)) && row.kind !== 'inbox_digest' && row.message.item) {
                await sendFullText(echo, person, row, messageId);
                return { keepSession: true };
            }
            if (!canReply(person)) return say(NO_PERMISSION);
            if (row.kind === 'inbox_digest') {
                return say('Bu bir özet. Tek bir etkileşime cevap vermek için "Hermes’e bırak"ı kullan ya da panelden cevapla.');
            }
            const item = row.message.item;
            if (!item) return say('Bu mesaja cevap yazılamıyor.');
            // Fresh from TryPost: whether it can still be answered, and whether someone already did (Echo, Hermes or the panel).
            const fetched = await fetchCurrent(item);
            if (fetched.gone) return say('Bu etkileşim artık bulunamadı; silinmiş olabilir.');
            const current = slim(fetched.item);
            const more = Boolean(row.message.templateMore) || imagesOf(fetched.item).length > 0;
            if (current.can_reply === false) return offerRead(echo, person, current, 'Bu etkileşime buradan cevap verilemiyor.', messageId, more);
            if (windowClosed(current, echo.store.now())) return offerRead(echo, person, current, '⌛ Bu etkileşimin cevap süresi dolmuş.', messageId, more);
            const previous = previousReply(echo, item, fetched.item);
            const draft = String(text).trim();
            // A new draft for a draft replaces it: its "Gönder" no longer sends.
            if (row.kind === 'inbox_confirm' && !echo.store.decision(row.id, person.phone)) {
                echo.store.startDecision(row.id, person.phone, 'replaced', messageId);
                echo.store.applyDecision(row.id, person.phone);
            }
            const head = [
                '📝 Şu cevabı göndereyim mi?',
                `${label(item)}, ${who(item)}: “${excerpt(item.text, 80)}”`,
                // Already answered: sending another one takes an explicit "Yine de gönder".
                ...(previous ? [replyNote(previous, echo.store.now())] : []),
            ].join('\n');
            let body = `${head}\n\n${draft}`;
            if (body.length > CONFIRM_LIMIT) {
                echo.enqueue({
                    project: project.id,
                    itemId: String(item.id),
                    kind: 'inbox_note',
                    person,
                    message: { text: draft, item, replyTo: messageId, onlyInWindow: true },
                    dedupeKey: `${project.id}:inbox-draft:${messageId}`,
                });
                body = `${head}\n\n(Cevabın bir önceki mesajda.)`;
            }
            echo.enqueue({
                project: project.id,
                itemId: String(item.id),
                kind: 'inbox_confirm',
                person,
                message: {
                    text: body,
                    buttons: [
                        { action: 'ib_send', title: previous ? 'Yine de gönder' : 'Gönder' },
                        { action: 'ib_edit', title: 'Düzenle' },
                        { action: 'ib_cancel', title: 'İptal' },
                    ],
                    item,
                    draft,
                    ...(previous ? { answered: true } : {}),
                    // "Yine de gönder": the newest reply shown, so TryPost lets this one through unless a newer one came.
                    ...(previous?.id ? { acknowledgedReplyId: String(previous.id) } : {}),
                    requestId: replyRequestId(project.id, messageId),
                    replyTo: messageId,
                    onlyInWindow: true,
                },
                dedupeKey: `${project.id}:inbox-confirm:${messageId}`,
            });
        },
    };
}
