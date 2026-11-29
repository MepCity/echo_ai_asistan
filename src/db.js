import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Durable state in one SQLite file:
 * - outbox:    every message Echo means to send, with its delivery status;
 *              survives restarts, retried with backoff, never sent twice for
 *              the same event (dedupe_key)
 * - inbox:     every WhatsApp message we received, processed in order per
 *              person by the worker; kept pending (with backoff) while the
 *              project is unreachable, so a reply is never lost. The WhatsApp
 *              message id is the key, so a retried Meta webhook acts once.
 * - windows:   when each person last wrote to us (24-hour service window)
 * - sessions:  "I asked you to type a note, the next message is the note"
 * - decisions: one decision per person per message, so a double tap acts once;
 *              'started' (owned by the inbound message that started it) until
 *              the project confirmed it, then 'applied'. A retry of the same
 *              message after a crash finds its own 'started' decision and
 *              finishes it instead of refusing. An approve/reject decision
 *              carries a request_id, created when it starts and sent with
 *              every attempt, so the project can tell a retry of this
 *              decision from anyone else's.
 * - media_cache: WhatsApp media ids of files Echo uploaded, per source URL
 *              (WhatsApp keeps them 30 days; Echo reuses them for 25)
 * - state:     small named values that must survive restarts (the day each
 *              person last got their digest)
 * - user_ids:  WhatsApp business-scoped user ids (BSUIDs) seen with a known
 *              person's phone number, so a later message that carries only
 *              the BSUID (a user with a username) still finds the person
 * - media_bridge: WhatsApp media people sent to the assistant, uploaded to
 *              a TryPost workspace. Keyed by the inbound message, the media,
 *              the project and its target (API URL + token fingerprint): a
 *              retry or redelivery of the same message never uploads twice,
 *              while a new message (even with the same media id) or another
 *              workspace always gets its own, unspent upload token. 'pending'
 *              rows wait for their next try (bounded), then 'uploaded' or 'failed'
 * - forwards:  delivery statuses of messages Echo did not send (the assistant
 *              sent them), waiting to be passed on to the assistant; retried
 *              with backoff, removed once it took them
 * - social_items: social inbox items (comments, DMs) a project told Echo about,
 *              one row per project and item id (a repeated webhook adds nothing).
 *              'notified' (sent on its own), 'held' (waiting for a digest or for
 *              quiet hours to end) or 'digested' (sent in a digest); who
 *              replied to it through Echo, if anyone
 * - reply_checks: inbox replies TryPost accepted but had not sent yet
 *              ('sending'/'pending'): re-checked with the same request_id on
 *              the worker's passes, a bounded number of times
 */
export function openDatabase(dataDir) {
    let file = ':memory:';
    if (dataDir !== ':memory:') {
        mkdirSync(dataDir, { recursive: true });
        file = join(dataDir, 'echo.db');
    }
    const db = new DatabaseSync(file);
    // The first media_bridge was keyed by media id only, which could hand out a spent upload token: it is
    // only a cache of 24-hour uploads, so it is dropped and created again with the full key.
    const bridgeColumns = db.prepare('PRAGMA table_info(media_bridge)').all().map((column) => column.name);
    if (bridgeColumns.length && !bridgeColumns.includes('wa_message_id')) db.exec('DROP TABLE media_bridge;');
    db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA busy_timeout = 5000;

        CREATE TABLE IF NOT EXISTS outbox (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            project         TEXT NOT NULL,
            item_id         TEXT,
            kind            TEXT NOT NULL,
            recipient       TEXT NOT NULL,
            message_json    TEXT NOT NULL,
            template_json   TEXT,
            fingerprint     TEXT,
            dedupe_key      TEXT UNIQUE,
            status          TEXT NOT NULL DEFAULT 'pending',
            attempts        INTEGER NOT NULL DEFAULT 0,
            next_attempt_at INTEGER NOT NULL DEFAULT 0,
            last_error      TEXT,
            wa_message_id   TEXT UNIQUE,
            failure_reported INTEGER NOT NULL DEFAULT 0,
            media_mode      INTEGER NOT NULL DEFAULT 0,
            created_at      INTEGER NOT NULL,
            updated_at      INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS outbox_due ON outbox (status, next_attempt_at);

        CREATE TABLE IF NOT EXISTS inbox (
            wa_message_id   TEXT PRIMARY KEY,
            phone           TEXT NOT NULL,
            payload_json    TEXT NOT NULL,
            route_json      TEXT,
            status          TEXT NOT NULL DEFAULT 'pending',
            attempts        INTEGER NOT NULL DEFAULT 0,
            next_attempt_at INTEGER NOT NULL DEFAULT 0,
            last_error      TEXT,
            notified        INTEGER NOT NULL DEFAULT 0,
            created_at      INTEGER NOT NULL,
            updated_at      INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS inbox_due ON inbox (status, next_attempt_at);
        CREATE INDEX IF NOT EXISTS inbox_phone ON inbox (phone, status);

        CREATE TABLE IF NOT EXISTS windows (
            phone           TEXT PRIMARY KEY,
            last_inbound_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sessions (
            phone       TEXT PRIMARY KEY,
            outbox_id   INTEGER NOT NULL,
            mode        TEXT NOT NULL,
            expires_at  INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS decisions (
            outbox_id  INTEGER NOT NULL,
            phone      TEXT NOT NULL,
            action     TEXT NOT NULL,
            decided_at INTEGER NOT NULL,
            state      TEXT NOT NULL DEFAULT 'applied',
            wa_message_id TEXT,
            request_id TEXT,
            PRIMARY KEY (outbox_id, phone)
        );

        CREATE TABLE IF NOT EXISTS media_cache (
            url        TEXT PRIMARY KEY,
            media_id   TEXT NOT NULL,
            created_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS state (
            key        TEXT PRIMARY KEY,
            value      TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS user_ids (
            user_id    TEXT PRIMARY KEY,
            phone      TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS media_bridge (
            wa_message_id   TEXT NOT NULL,
            wa_media_id     TEXT NOT NULL,
            project         TEXT NOT NULL,
            target          TEXT NOT NULL,
            status          TEXT NOT NULL DEFAULT 'pending',
            upload_token    TEXT,
            media_type      TEXT,
            attempts        INTEGER NOT NULL DEFAULT 0,
            next_attempt_at INTEGER NOT NULL DEFAULT 0,
            last_error      TEXT,
            created_at      INTEGER NOT NULL,
            updated_at      INTEGER NOT NULL,
            PRIMARY KEY (wa_message_id, wa_media_id, project, target)
        );

        CREATE TABLE IF NOT EXISTS forwards (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            dedupe_key      TEXT UNIQUE,
            payload_json    TEXT NOT NULL,
            status          TEXT NOT NULL DEFAULT 'pending',
            attempts        INTEGER NOT NULL DEFAULT 0,
            next_attempt_at INTEGER NOT NULL DEFAULT 0,
            last_error      TEXT,
            created_at      INTEGER NOT NULL,
            updated_at      INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS forwards_due ON forwards (status, next_attempt_at);

        CREATE TABLE IF NOT EXISTS social_items (
            project      TEXT NOT NULL,
            item_id      TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            state        TEXT NOT NULL,
            received_at  INTEGER NOT NULL,
            notified_at  INTEGER,
            replied_by   TEXT,
            replied_at   INTEGER,
            PRIMARY KEY (project, item_id)
        );
        CREATE INDEX IF NOT EXISTS social_items_state ON social_items (project, state, received_at);

        CREATE TABLE IF NOT EXISTS reply_checks (
            outbox_id     INTEGER NOT NULL,
            phone         TEXT NOT NULL,
            project       TEXT NOT NULL,
            attempts      INTEGER NOT NULL DEFAULT 0,
            next_check_at INTEGER NOT NULL,
            created_at    INTEGER NOT NULL,
            PRIMARY KEY (outbox_id, phone)
        );
    `);
    migrate(db);
    return db;
}

/** Adds columns that databases created by older versions lack. */
function migrate(db) {
    const columns = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
    if (!columns('decisions').includes('state')) {
        // Decisions recorded before states existed were applied (they were recorded and acted on together).
        db.exec(`
            ALTER TABLE decisions ADD COLUMN state TEXT NOT NULL DEFAULT 'applied';
            ALTER TABLE decisions ADD COLUMN wa_message_id TEXT;
        `);
    }
    if (!columns('decisions').includes('request_id')) {
        // Decisions started before request ids existed keep NULL: a resume cannot verify them.
        db.exec('ALTER TABLE decisions ADD COLUMN request_id TEXT;');
    }
    if (!columns('outbox').includes('failure_reported')) {
        // Failures from before the upgrade were already reported at the time.
        db.exec(`
            ALTER TABLE outbox ADD COLUMN failure_reported INTEGER NOT NULL DEFAULT 0;
            UPDATE outbox SET failure_reported = 1 WHERE status = 'failed';
        `);
    }
    if (!columns('outbox').includes('media_mode')) {
        // 0: media by link, 1: media uploaded to WhatsApp, 2: without media.
        db.exec('ALTER TABLE outbox ADD COLUMN media_mode INTEGER NOT NULL DEFAULT 0;');
    }
    db.exec('CREATE INDEX IF NOT EXISTS outbox_item ON outbox (project, item_id, kind);');
}

const bridgeKey = ({ messageId, mediaId, project, target }) => [String(messageId), String(mediaId), String(project), String(target)];

export function createStore(db, now = () => Date.now()) {
    const q = (sql) => db.prepare(sql);

    const statements = {
        insertOutbox: q(`INSERT OR IGNORE INTO outbox
            (project, item_id, kind, recipient, message_json, template_json, fingerprint, dedupe_key, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
        due: q(`SELECT * FROM outbox WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY id LIMIT ?`),
        claim: q(`UPDATE outbox SET status = 'sending', attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'pending'`),
        outboxById: q(`SELECT * FROM outbox WHERE id = ?`),
        outboxByWaId: q(`SELECT * FROM outbox WHERE wa_message_id = ?`),
        markSent: q(`UPDATE outbox SET status = 'sent', wa_message_id = ?, last_error = NULL, updated_at = ? WHERE id = ?`),
        reschedule: q(`UPDATE outbox SET status = 'pending', next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ?`),
        fail: q(`UPDATE outbox SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?`),
        skip: q(`UPDATE outbox SET status = 'skipped', last_error = ?, updated_at = ? WHERE id = ?`),
        // Waiting, not failing: back to pending without counting the try.
        defer: q(`UPDATE outbox SET status = 'pending', attempts = MAX(attempts - 1, 0), next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ?`),
        outboxByDedupe: q(`SELECT * FROM outbox WHERE dedupe_key = ?`),
        setStatus: q(`UPDATE outbox SET status = ?, last_error = COALESCE(?, last_error), updated_at = ? WHERE wa_message_id = ?`),
        recoverStuck: q(`UPDATE outbox SET status = 'pending', updated_at = ? WHERE status = 'sending' AND updated_at < ?`),
        receive: q(`INSERT OR IGNORE INTO inbox (wa_message_id, phone, payload_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`),
        // The oldest due message of each person whose earlier messages are all finished.
        inboxNext: q(`SELECT i.rowid AS seq, i.* FROM inbox i
            WHERE i.status = 'pending' AND i.next_attempt_at <= ?
              AND NOT EXISTS (SELECT 1 FROM inbox e WHERE e.phone = i.phone AND e.rowid < i.rowid AND e.status IN ('pending', 'processing'))
            ORDER BY i.rowid LIMIT 1`),
        inboxById: q(`SELECT rowid AS seq, * FROM inbox WHERE wa_message_id = ?`),
        claimInbox: q(`UPDATE inbox SET status = 'processing', attempts = attempts + 1, updated_at = ? WHERE wa_message_id = ? AND status = 'pending'`),
        setRoute: q(`UPDATE inbox SET route_json = ?, updated_at = ? WHERE wa_message_id = ?`),
        inboxDone: q(`UPDATE inbox SET status = 'done', last_error = NULL, updated_at = ? WHERE wa_message_id = ?`),
        inboxRetry: q(`UPDATE inbox SET status = 'pending', next_attempt_at = ?, last_error = ?, updated_at = ? WHERE wa_message_id = ?`),
        inboxFail: q(`UPDATE inbox SET status = 'failed', last_error = ?, updated_at = ? WHERE wa_message_id = ?`),
        inboxNotified: q(`UPDATE inbox SET notified = 1 WHERE wa_message_id = ? AND notified = 0`),
        recoverInbox: q(`UPDATE inbox SET status = 'pending', updated_at = ? WHERE status = 'processing' AND updated_at < ?`),
        inboxStats: q(`SELECT status, COUNT(*) AS count FROM inbox GROUP BY status`),
        touchWindow: q(`INSERT INTO windows (phone, last_inbound_at) VALUES (?, ?)
            ON CONFLICT(phone) DO UPDATE SET last_inbound_at = excluded.last_inbound_at`),
        window: q(`SELECT last_inbound_at FROM windows WHERE phone = ?`),
        setSession: q(`INSERT INTO sessions (phone, outbox_id, mode, expires_at) VALUES (?, ?, ?, ?)
            ON CONFLICT(phone) DO UPDATE SET outbox_id = excluded.outbox_id, mode = excluded.mode, expires_at = excluded.expires_at`),
        session: q(`SELECT * FROM sessions WHERE phone = ? AND expires_at > ?`),
        clearSession: q(`DELETE FROM sessions WHERE phone = ?`),
        // Failed requests whose failure the project was not told about yet.
        unreported: q(`SELECT * FROM outbox WHERE status = 'failed' AND failure_reported = 0 AND next_attempt_at <= ? ORDER BY id LIMIT ?`),
        markReported: q(`UPDATE outbox SET failure_reported = 1 WHERE id = ?`),
        delayReport: q(`UPDATE outbox SET next_attempt_at = ? WHERE id = ?`),
        decision: q(`SELECT * FROM decisions WHERE outbox_id = ? AND phone = ?`),
        startDecision: q(`INSERT OR IGNORE INTO decisions (outbox_id, phone, action, decided_at, state, wa_message_id, request_id) VALUES (?, ?, ?, ?, 'started', ?, ?)`),
        applyDecision: q(`UPDATE decisions SET state = 'applied' WHERE outbox_id = ? AND phone = ?`),
        adoptDecision: q(`UPDATE decisions SET wa_message_id = ? WHERE outbox_id = ? AND phone = ? AND state = 'started'`),
        undecide: q(`DELETE FROM decisions WHERE outbox_id = ? AND phone = ? AND state = 'started' AND wa_message_id = ?`),
        stats: q(`SELECT status, COUNT(*) AS count FROM outbox GROUP BY status`),
        setMediaMode: q(`UPDATE outbox SET media_mode = ?, updated_at = ? WHERE id = ?`),
        // A message whose media Meta could not fetch: send it again, the next way (upload, then without media).
        retryMedia: q(`UPDATE outbox SET media_mode = ?, status = 'pending', next_attempt_at = 0, last_error = ?, updated_at = ? WHERE id = ?`),
        mediaCached: q(`SELECT media_id FROM media_cache WHERE url = ? AND created_at > ?`),
        cacheMedia: q(`INSERT INTO media_cache (url, media_id, created_at) VALUES (?, ?, ?)
            ON CONFLICT(url) DO UPDATE SET media_id = excluded.media_id, created_at = excluded.created_at`),
        dropMedia: q(`DELETE FROM media_cache WHERE url = ?`),
        getState: q(`SELECT value FROM state WHERE key = ?`),
        setState: q(`INSERT INTO state (key, value, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`),
        dedupeUsed: q(`SELECT 1 FROM outbox WHERE dedupe_key = ?`),
        requests: q(`SELECT * FROM outbox WHERE project = ? AND kind = ? AND item_id IS NOT NULL AND status != 'skipped' AND created_at > ? ORDER BY id`),
        decidedOnItem: q(`SELECT 1 FROM decisions d JOIN outbox o ON o.id = d.outbox_id
            WHERE o.project = ? AND o.item_id = ? AND d.phone = ? LIMIT 1`),
        queueForward: q(`INSERT OR IGNORE INTO forwards (dedupe_key, payload_json, created_at, updated_at) VALUES (?, ?, ?, ?)`),
        forwardsDue: q(`SELECT * FROM forwards WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY id LIMIT ?`),
        forwardDone: q(`DELETE FROM forwards WHERE id = ?`),
        forwardRetry: q(`UPDATE forwards SET attempts = attempts + 1, next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ?`),
        forwardFail: q(`UPDATE forwards SET status = 'failed', attempts = attempts + 1, last_error = ?, updated_at = ? WHERE id = ?`),
        forwardStats: q(`SELECT status, COUNT(*) AS count FROM forwards GROUP BY status`),
        learnUserId: q(`INSERT INTO user_ids (user_id, phone, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(user_id) DO UPDATE SET phone = excluded.phone, updated_at = excluded.updated_at
            WHERE user_ids.phone != excluded.phone`),
        phoneForUserId: q(`SELECT phone FROM user_ids WHERE user_id = ?`),
        bridged: q(`SELECT * FROM media_bridge WHERE wa_message_id = ? AND wa_media_id = ? AND project = ? AND target = ?`),
        bridgeAttempt: q(`INSERT INTO media_bridge (wa_message_id, wa_media_id, project, target, status, attempts, next_attempt_at, last_error, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'pending', 1, ?, ?, ?, ?)
            ON CONFLICT(wa_message_id, wa_media_id, project, target) DO UPDATE SET status = 'pending', attempts = media_bridge.attempts + 1,
                next_attempt_at = excluded.next_attempt_at, last_error = excluded.last_error, updated_at = excluded.updated_at
            RETURNING attempts`),
        bridgeDone: q(`INSERT INTO media_bridge (wa_message_id, wa_media_id, project, target, status, upload_token, media_type, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'uploaded', ?, ?, ?, ?)
            ON CONFLICT(wa_message_id, wa_media_id, project, target) DO UPDATE SET status = 'uploaded', upload_token = excluded.upload_token,
                media_type = excluded.media_type, last_error = NULL, updated_at = excluded.updated_at`),
        bridgeFailed: q(`INSERT INTO media_bridge (wa_message_id, wa_media_id, project, target, status, last_error, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'failed', ?, ?, ?)
            ON CONFLICT(wa_message_id, wa_media_id, project, target) DO UPDATE SET status = 'failed', last_error = excluded.last_error, updated_at = excluded.updated_at`),
        // A deferred message: back to pending without counting a try (it was waiting, not failing).
        inboxDefer: q(`UPDATE inbox SET status = 'pending', attempts = MAX(attempts - 1, 0), next_attempt_at = ?, updated_at = ? WHERE wa_message_id = ?`),
        inboxDue: q(`UPDATE inbox SET next_attempt_at = 0 WHERE wa_message_id = ? AND status = 'pending'`),
        socialAdd: q(`INSERT OR IGNORE INTO social_items (project, item_id, payload_json, state, received_at, notified_at) VALUES (?, ?, ?, ?, ?, ?)`),
        socialItem: q(`SELECT * FROM social_items WHERE project = ? AND item_id = ?`),
        socialHeld: q(`SELECT * FROM social_items WHERE project = ? AND state = 'held' ORDER BY received_at, rowid`),
        socialRecent: q(`SELECT COUNT(*) AS count FROM social_items WHERE project = ? AND state IN ('notified', 'digested') AND notified_at > ?`),
        socialMark: q(`UPDATE social_items SET state = ?, notified_at = ? WHERE project = ? AND item_id = ?`),
        socialReplied: q(`UPDATE social_items SET replied_by = ?, replied_at = ? WHERE project = ? AND item_id = ?`),
        itemNotified: q(`SELECT recipient, wa_message_id FROM outbox WHERE project = ? AND item_id = ? AND kind = 'inbox' ORDER BY id`),
        itemSentDrafts: q(`SELECT o.message_json, d.phone, d.decided_at FROM outbox o JOIN decisions d ON d.outbox_id = o.id
            WHERE o.project = ? AND o.item_id = ? AND o.kind = 'inbox_confirm' AND d.action = 'send' AND d.state = 'applied' ORDER BY d.decided_at`),
        itemReplyDrafts: q(`SELECT o.message_json, d.phone, d.decided_at FROM outbox o JOIN decisions d ON d.outbox_id = o.id
            WHERE o.project = ? AND o.item_id = ? AND o.kind = 'inbox_confirm' AND d.action = 'send' ORDER BY d.decided_at`),
        checkReply: q(`INSERT INTO reply_checks (outbox_id, phone, project, next_check_at, created_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(outbox_id, phone) DO NOTHING`),
        replyChecksDue: q(`SELECT * FROM reply_checks WHERE project = ? AND next_check_at <= ? ORDER BY next_check_at LIMIT ?`),
        replyCheckLater: q(`UPDATE reply_checks SET attempts = attempts + 1, next_check_at = ? WHERE outbox_id = ? AND phone = ? RETURNING attempts`),
        replyCheckDone: q(`DELETE FROM reply_checks WHERE outbox_id = ? AND phone = ?`),
        undecideAny: q(`DELETE FROM decisions WHERE outbox_id = ? AND phone = ? AND state = 'started'`),
    };

    const parseInbox = (row) =>
        row && { ...row, message: JSON.parse(row.payload_json), route: row.route_json ? JSON.parse(row.route_json) : null };

    const parse = (row) =>
        row && {
            ...row,
            message: JSON.parse(row.message_json),
            template: row.template_json ? JSON.parse(row.template_json) : null,
        };

    return {
        /** Runs fn (synchronous) in one transaction: all of its writes are stored, or none. */
        now,
        transaction(fn) {
            db.exec('BEGIN IMMEDIATE');
            try {
                const result = fn();
                db.exec('COMMIT');
                return result;
            } catch (error) {
                db.exec('ROLLBACK');
                throw error;
            }
        },
        /** @returns {number|null} the new id, or null when dedupe_key was already used */
        enqueue({ project, itemId = null, kind, recipient, message, template = null, fingerprint = null, dedupeKey = null }) {
            const t = now();
            const result = statements.insertOutbox.run(
                project, itemId, kind, recipient, JSON.stringify(message),
                template ? JSON.stringify(template) : null, fingerprint, dedupeKey, t, t,
            );
            return result.changes ? Number(result.lastInsertRowid) : null;
        },
        due: (limit = 20) => statements.due.all(now(), limit).map(parse),
        claim: (id) => statements.claim.run(now(), id).changes === 1,
        outbox: (id) => parse(statements.outboxById.get(id)),
        outboxByWaId: (waId) => parse(statements.outboxByWaId.get(waId)),
        markSent: (id, waId) => statements.markSent.run(waId, now(), id),
        reschedule: (id, delayMs, error) => statements.reschedule.run(now() + delayMs, error, now(), id),
        fail: (id, error) => statements.fail.run(error, now(), id),
        skip: (id, reason) => statements.skip.run(reason, now(), id),
        defer: (id, delayMs, reason) => statements.defer.run(now() + delayMs, reason, now(), id),
        outboxByDedupe: (key) => parse(statements.outboxByDedupe.get(key)) ?? null,
        setStatusByWaId: (waId, status, error = null) => statements.setStatus.run(status, error, now(), waId).changes,
        recoverStuck: (olderThanMs) => statements.recoverStuck.run(now(), now() - olderThanMs).changes,
        /** Stores an inbound WhatsApp message. @returns {boolean} true the first time this id is seen */
        receive: (message, phone) => statements.receive.run(message.id, phone, JSON.stringify(message), now(), now()).changes === 1,
        inboxNext: () => parseInbox(statements.inboxNext.get(now())) ?? null,
        inbox: (waId) => parseInbox(statements.inboxById.get(waId)) ?? null,
        claimInbox: (waId) => statements.claimInbox.run(now(), waId).changes === 1,
        /** Remembers where a message goes (and how far it got), so a retry ends up in the same place. */
        setRoute: (waId, route) => statements.setRoute.run(JSON.stringify(route), now(), waId),
        inboxDone: (waId) => statements.inboxDone.run(now(), waId),
        inboxRetry: (waId, delayMs, error) => statements.inboxRetry.run(now() + delayMs, error, now(), waId),
        inboxFail: (waId, error) => statements.inboxFail.run(error, now(), waId),
        /** @returns {boolean} true the first time: one "I'll try again later" message per inbound message */
        inboxNotified: (waId) => statements.inboxNotified.run(waId).changes === 1,
        recoverInbox: (olderThanMs) => statements.recoverInbox.run(now(), now() - olderThanMs).changes,
        inboxStats: () => Object.fromEntries(statements.inboxStats.all().map((row) => [row.status, row.count])),
        touchWindow: (phone) => statements.touchWindow.run(phone, now()),
        windowOpen(phone, marginMs = 10 * 60 * 1000) {
            const row = statements.window.get(phone);
            return Boolean(row) && now() - row.last_inbound_at < 24 * 60 * 60 * 1000 - marginMs;
        },
        setSession: (phone, outboxId, mode, ttlMs = 30 * 60 * 1000) => statements.setSession.run(phone, outboxId, mode, now() + ttlMs),
        session: (phone) => statements.session.get(phone, now()) ?? null,
        clearSession: (phone) => statements.clearSession.run(phone),
        unreportedFailures: (limit = 50) => statements.unreported.all(now(), limit).map(parse),
        markReported: (id) => statements.markReported.run(id),
        delayReport: (id, delayMs) => statements.delayReport.run(now() + delayMs, id),
        decision: (outboxId, phone) => statements.decision.get(outboxId, phone) ?? null,
        /**
         * Records a decision as started by an inbound message. `requestId` may be a
         * function of the start time (it is stored with the row and reused on every retry).
         * @returns {boolean} false when the person already has one
         */
        startDecision(outboxId, phone, action, waMessageId, requestId = null) {
            const t = now();
            const id = typeof requestId === 'function' ? requestId(t) : requestId;
            return statements.startDecision.run(outboxId, phone, action, t, waMessageId, id).changes === 1;
        },
        /** The project confirmed it. */
        applyDecision: (outboxId, phone) => statements.applyDecision.run(outboxId, phone),
        /** Hands a started decision left behind by a message that will never finish to another message. */
        adoptDecision: (outboxId, phone, waMessageId) => statements.adoptDecision.run(waMessageId, outboxId, phone).changes === 1,
        /** Removes a decision that was started by this message and could not be applied. Applied decisions stay. */
        undecide: (outboxId, phone, waMessageId) => statements.undecide.run(outboxId, phone, waMessageId),
        stats: () => Object.fromEntries(statements.stats.all().map((row) => [row.status, row.count])),
        setMediaMode: (id, mode) => statements.setMediaMode.run(mode, now(), id),
        retryMedia: (id, mode, error) => statements.retryMedia.run(mode, error, now(), id),
        /** @returns {string|null} a WhatsApp media id uploaded for this URL less than maxAgeMs ago */
        cachedMedia: (url, maxAgeMs) => statements.mediaCached.get(url, now() - maxAgeMs)?.media_id ?? null,
        cacheMedia: (url, mediaId) => statements.cacheMedia.run(url, mediaId, now()),
        dropMedia: (url) => statements.dropMedia.run(url),
        getState: (key) => statements.getState.get(key)?.value ?? null,
        setState: (key, value) => statements.setState.run(key, String(value), now()),
        /** @returns {boolean} true when a message with this dedupe key was already queued */
        dedupeUsed: (key) => Boolean(statements.dedupeUsed.get(key)),
        /** Requests of one kind created since `sinceMs` (not skipped), oldest first. */
        requests: (project, kind, sinceMs) => statements.requests.all(project, kind, sinceMs).map(parse),
        /** @returns {boolean} true when the person has a decision (started or applied) on any request about this item */
        decidedOnItem: (project, itemId, phone) => Boolean(statements.decidedOnItem.get(project, String(itemId), phone)),
        /** Queues something for the assistant. @returns {boolean} false when this dedupe key was already queued */
        queueForward: (payload, dedupeKey = null) => statements.queueForward.run(dedupeKey, JSON.stringify(payload), now(), now()).changes === 1,
        forwardsDue: (limit = 50) => statements.forwardsDue.all(now(), limit).map((row) => ({ ...row, payload: JSON.parse(row.payload_json) })),
        forwardDone: (id) => statements.forwardDone.run(id),
        forwardRetry: (id, delayMs, error) => statements.forwardRetry.run(now() + delayMs, error, now(), id),
        forwardFail: (id, error) => statements.forwardFail.run(error, now(), id),
        forwardStats: () => Object.fromEntries(statements.forwardStats.all().map((row) => [row.status, row.count])),
        /** Remembers that this BSUID belongs to this phone number. @returns {boolean} true when it was new or changed */
        learnUserId: (userId, phone) => statements.learnUserId.run(userId, phone, now()).changes === 1,
        phoneForUserId: (userId) => statements.phoneForUserId.get(userId)?.phone ?? null,
        /**
         * What the media bridge did for one key { messageId, mediaId, project, target }:
         * { status: 'pending'|'uploaded'|'failed', upload_token, attempts, next_attempt_at, ... } or null.
         */
        bridged: (key) => statements.bridged.get(...bridgeKey(key)) ?? null,
        /** Records a failed (retryable) try, the next one not before `delayMs`. @returns {number} the tries so far */
        bridgeAttempt: (key, error, delayMs = 0) => Number(statements.bridgeAttempt.get(...bridgeKey(key), now() + delayMs, error, now(), now()).attempts),
        bridgeDone: (key, uploadToken, mediaType) => statements.bridgeDone.run(...bridgeKey(key), uploadToken, mediaType, now(), now()),
        bridgeFailed: (key, error) => statements.bridgeFailed.run(...bridgeKey(key), error, now(), now()),
        /** Puts a message back to wait (e.g. for its media upload) without counting a try. */
        inboxDefer: (waId, delayMs) => statements.inboxDefer.run(now() + delayMs, now(), waId),
        /** Makes a waiting message due now (its media upload finished). */
        inboxDue: (waId) => statements.inboxDue.run(waId),
        /**
         * Records a social inbox item as 'notified' or 'held'.
         * @returns {boolean} false when this item id was already recorded (a repeated webhook)
         */
        socialAdd: (project, item, state) =>
            statements.socialAdd.run(project, String(item.id), JSON.stringify(item), state, now(), state === 'notified' ? now() : null).changes === 1,
        socialItem: (project, itemId) => {
            const row = statements.socialItem.get(project, String(itemId));
            return row ? { ...row, item: JSON.parse(row.payload_json) } : null;
        },
        /** Items waiting for a digest (or for quiet hours to end), oldest first. */
        socialHeld: (project) => statements.socialHeld.all(project).map((row) => ({ ...row, item: JSON.parse(row.payload_json) })),
        /** How many items were sent (on their own or in a digest) since `sinceMs`. */
        socialRecent: (project, sinceMs) => Number(statements.socialRecent.get(project, sinceMs).count),
        socialMark: (project, itemId, state) => statements.socialMark.run(state, now(), project, String(itemId)),
        socialReplied: (project, itemId, by) => statements.socialReplied.run(by, now(), project, String(itemId)),
        /** Who got an item's own notification (one 'inbox' row per person) and its WhatsApp message id. */
        itemNotified: (project, itemId) => statements.itemNotified.all(project, String(itemId)),
        /** Replies to an item sent through Echo: the draft and who sent it, oldest first. */
        itemSentDrafts: (project, itemId) =>
            statements.itemSentDrafts.all(project, String(itemId)).map((row) => ({ phone: row.phone, draft: JSON.parse(row.message_json).draft ?? '', at: row.decided_at })),
        /** Replies to an item sent or being sent through Echo ("Gönder" pressed): the draft, its request_id and who sent it, oldest first. */
        itemReplyDrafts: (project, itemId) =>
            statements.itemReplyDrafts.all(project, String(itemId)).map((row) => {
                const message = JSON.parse(row.message_json);
                return { phone: row.phone, draft: message.draft ?? '', requestId: message.requestId ?? null, at: row.decided_at };
            }),
        /** Remembers to re-check a reply TryPost had not sent yet (kept as it is when already waiting). */
        checkReply: (outboxId, phone, project, delayMs) => statements.checkReply.run(outboxId, phone, project, now() + delayMs, now()),
        replyChecksDue: (project, limit = 20) => statements.replyChecksDue.all(project, now(), limit),
        /** @returns {number} the checks made so far */
        replyCheckLater: (outboxId, phone, delayMs) => Number(statements.replyCheckLater.get(now() + delayMs, outboxId, phone)?.attempts ?? 0),
        replyCheckDone: (outboxId, phone) => statements.replyCheckDone.run(outboxId, phone),
        /** Removes a started (never applied) decision, whichever message started it. */
        undecideAny: (outboxId, phone) => statements.undecideAny.run(outboxId, phone),
    };
}
