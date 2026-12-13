#!/usr/bin/env bash
# Sets up Hermes Agent (Nous Research) as the conversational assistant behind Echo's
# WhatsApp number. Run on the VM as ubuntu, after install.sh:
#   bash /opt/echo/app/deploy/oracle/hermes/setup-hermes.sh               # kurulum + girisler
#   bash /opt/echo/app/deploy/oracle/hermes/setup-hermes.sh --skip-login  # sadece ayarlari yenile
# Safe to run again: it re-syncs the WhatsApp secrets from /opt/echo/.env, keeps the
# allowed numbers, logins and your own config.yaml settings.
#
# How it fits: Meta calls only Echo (/whatsapp). Echo forwards what it does not handle
# itself to Hermes at http://hermes:8090/whatsapp/webhook (compose network only, never
# public), signed with the app secret like Meta does. Hermes answers through the
# WhatsApp Cloud API with the same number.
set -euo pipefail

APP=/opt/echo/app
ECHO_ENV=/opt/echo/.env
ECHO_CONFIG=/opt/echo/config.json
COMPOSE_FILE=$APP/deploy/oracle/docker-compose.yml
HERE=$APP/deploy/oracle/hermes
DATA=/opt/hermes/data
HENV=$DATA/.env
ASSISTANT_URL="http://hermes:8090/whatsapp/webhook"
DEFAULT_ALLOWED="905418557902"

SKIP_LOGIN=""
[ "${1:-}" = "--skip-login" ] && SKIP_LOGIN=1

say()  { printf '\n==> %s\n' "$*"; }
fail() { printf '\nHATA: %s\n' "$*" >&2; exit 1; }
ask_yes() {   # question default(E|h) -> 0 for yes
  local answer
  read -rp "$1 [$( [ "$2" = E ] && echo 'E/h' || echo 'e/H' )]: " answer </dev/tty || answer=""
  answer=${answer:-$2}
  [[ $answer =~ ^[EeYy] ]]
}

[ "$(id -un)" = root ] && fail "ubuntu kullanicisiyla calistir (sudo olmadan)."
[ -d "$APP/.git" ] || fail "$APP yok. Once install.sh calistir."
[ -f "$ECHO_ENV" ] || fail "$ECHO_ENV yok. Once install.sh calistir."
[ -f "$ECHO_CONFIG" ] || fail "$ECHO_CONFIG yok. Once install.sh calistir."
if docker info >/dev/null 2>&1; then DOCKER=(docker); else DOCKER=(sudo docker); fi
compose() { "${DOCKER[@]}" compose -f "$COMPOSE_FILE" --env-file "$ECHO_ENV" --profile hermes "$@"; }
hermes() { compose exec hermes hermes "$@"; }

# --- Tools on the VM -------------------------------------------------------------------
command -v jq >/dev/null || sudo apt-get install -y jq >/dev/null
python3 -c 'import yaml' 2>/dev/null || sudo apt-get install -y python3-yaml >/dev/null

# --- Values from Echo's .env (never printed) -------------------------------------------
echo_get() { sed -n "s/^$1=//p" "$ECHO_ENV" | tail -n 1 | sed "s/^'\(.*\)'\$/\1/"; }
echo_set() { printf "%s='%s'\n" "$1" "$2" >> "$ECHO_ENV"; }
for key in WA_ACCESS_TOKEN WA_APP_SECRET WA_PHONE_NUMBER_ID; do
  [ -n "$(echo_get "$key")" ] || fail "$key $ECHO_ENV icinde yok."
done
# The container's hermes user takes the VM user's ids, so both can use /opt/hermes/data.
[ -n "$(echo_get HERMES_UID)" ] || echo_set HERMES_UID "$(id -u)"
[ -n "$(echo_get HERMES_GID)" ] || echo_set HERMES_GID "$(id -g)"

# --- Hermes home: /opt/hermes/data ------------------------------------------------------
say "Hermes klasoru: $DATA"
[ -d "$DATA" ] || sudo mkdir -p "$DATA"
sudo chown "$(id -u):$(id -g)" /opt/hermes "$DATA"
touch "$HENV" && chmod 600 "$HENV"

henv_get() { sed -n "s/^$1=//p" "$HENV" | tail -n 1; }
henv_set() {   # KEY VALUE: replaces the key, keeps every other line
  case $2 in *$'\n'*|*' '*) fail "$1 bosluk ya da satir sonu iceremez." ;; esac
  local tmp; tmp=$(mktemp "$DATA/.env.XXXXXX")
  grep -v "^$1=" "$HENV" > "$tmp" || true
  printf '%s=%s\n' "$1" "$2" >> "$tmp"
  chmod 600 "$tmp" && mv "$tmp" "$HENV"
}

# Synced on every run, so a rotated WhatsApp token reaches Hermes too.
henv_set WHATSAPP_CLOUD_PHONE_NUMBER_ID "$(echo_get WA_PHONE_NUMBER_ID)"
henv_set WHATSAPP_CLOUD_ACCESS_TOKEN "$(echo_get WA_ACCESS_TOKEN)"
henv_set WHATSAPP_CLOUD_APP_SECRET "$(echo_get WA_APP_SECRET)"
henv_set WHATSAPP_CLOUD_API_VERSION v23.0
henv_set WHATSAPP_CLOUD_WEBHOOK_PORT 8090
henv_set WHATSAPP_CLOUD_WEBHOOK_PATH /whatsapp/webhook
# Meta never calls Hermes (Echo does), but the adapter wants a verify token.
[ -n "$(henv_get WHATSAPP_CLOUD_VERIFY_TOKEN)" ] || henv_set WHATSAPP_CLOUD_VERIFY_TOKEN "$(openssl rand -hex 16)"
# Who may talk to Hermes: the same people Echo lets through (config.json assistant.allowedPeople,
# by default the inbox repliers = approvers), worked out by Echo itself from config.json. Echo is the
# real gate; this keeps Hermes' own list in step. If Echo cannot tell (image not built, config
# error), the current line is kept.
ALLOWED=$(compose run --rm --no-deps -T echo node --no-warnings src/assistant-users.js 2>/dev/null || true)
if [[ $ALLOWED =~ ^[0-9]+(,[0-9]+)*$ ]]; then
  henv_set WHATSAPP_CLOUD_ALLOWED_USERS "$ALLOWED"
  echo "WHATSAPP_CLOUD_ALLOWED_USERS config.json'dan alindi (assistant.allowedPeople)."
else
  echo "UYARI: Asistan izinli kisileri config.json'dan alinamadi (bos, assistant ayari henuz yok ya da imaj yok); WHATSAPP_CLOUD_ALLOWED_USERS oldugu gibi birakildi. Ilk kurulumdan sonra update.sh tekrar dener."
  [ -n "$(henv_get WHATSAPP_CLOUD_ALLOWED_USERS)" ] || henv_set WHATSAPP_CLOUD_ALLOWED_USERS "$DEFAULT_ALLOWED"
fi
[ -n "$(henv_get WHATSAPP_CLOUD_HOME_CHANNEL)" ] || henv_set WHATSAPP_CLOUD_HOME_CHANNEL "$DEFAULT_ALLOWED"
[ -n "$(henv_get HERMES_TIMEZONE)" ] || henv_set HERMES_TIMEZONE Europe/Istanbul
if grep -Eq '^(WHATSAPP_CLOUD_ALLOW_ALL_USERS|GATEWAY_ALLOW_ALL_USERS)=(true|1|yes)' "$HENV"; then
  fail "$HENV icinde ALLOW_ALL_USERS acik; kapat (sadece izinli numaralar yazabilmeli)."
fi
echo "WhatsApp ayarlari yazildi (degerler gosterilmez). Izinli numaralar: $(henv_get WHATSAPP_CLOUD_ALLOWED_USERS)"

# --- Persona and config.yaml ---------------------------------------------------------------
if [ ! -f "$DATA/SOUL.md" ] || grep -q 'echo-managed' "$DATA/SOUL.md"; then
  cp "$HERE/SOUL.md" "$DATA/SOUL.md"
  echo "SOUL.md (Echo AI Asistan kimligi) yazildi."
else
  echo "SOUL.md senin duzenledigin haliyle birakildi."
fi
# --- Turkish approval card: Hermes plugin echo_onay_tr ------------------------------------------
# Hermes writes the middle of its WhatsApp approval card in fixed English (tool name, "UNTRUSTED",
# a JSON dump) with no setting to change it. The plugin (plugins/echo_onay_tr/__init__.py) swaps only
# that text for a short Turkish summary of TryPost and studio calls; the approval itself is unchanged.
# If a Hermes update moves the code it wraps, it does nothing and Hermes' own card is shown (checked
# at the end of this script). Kept in step with the repo unless plugin.yaml loses its echo-managed line.
PLUGIN_SRC=$HERE/plugins/echo_onay_tr
PLUGIN_DST=$DATA/plugins/echo_onay_tr
mkdir -p "$DATA/plugins"
if [ ! -f "$PLUGIN_DST/plugin.yaml" ] || grep -q 'echo-managed' "$PLUGIN_DST/plugin.yaml"; then
  mkdir -p "$PLUGIN_DST"
  for file in plugin.yaml __init__.py render.py; do
    install -m 644 "$PLUGIN_SRC/$file" "$PLUGIN_DST/$file"
  done
  rm -rf "$PLUGIN_DST/__pycache__"
  echo "Turkce onay mesaji eklentisi kopyalandi: $PLUGIN_DST"
else
  echo "$PLUGIN_DST senin duzenledigin haliyle birakildi."
fi
# --- Turkish usage-limit message: Hermes plugin echo_limit_tr -----------------------------------
# When the model's usage limit is reached Hermes answers in fixed English, with CLI advice and the
# reset time in UTC. The plugin (plugins/echo_limit_tr/__init__.py) swaps only that copy for a short
# Turkish message with the reset time in Istanbul time; retries and every other failure are unchanged.
LIMIT_SRC=$HERE/plugins/echo_limit_tr
LIMIT_DST=$DATA/plugins/echo_limit_tr
if [ ! -f "$LIMIT_DST/plugin.yaml" ] || grep -q 'echo-managed' "$LIMIT_DST/plugin.yaml"; then
  mkdir -p "$LIMIT_DST"
  for file in plugin.yaml __init__.py; do
    install -m 644 "$LIMIT_SRC/$file" "$LIMIT_DST/$file"
  done
  rm -rf "$LIMIT_DST/__pycache__"
  echo "Turkce limit mesaji eklentisi kopyalandi: $LIMIT_DST"
else
  echo "$LIMIT_DST senin duzenledigin haliyle birakildi."
fi

python3 -I "$HERE/configure.py" "$DATA/config.yaml"
echo "config.yaml: saglayici openai-codex (secilen model korunur), TryPost MCP (OAuth, yazma araclari onayli), studio MCP (Higgsfield gorsel/ses; uretim ve TryPost'a ekleme onayli), riskli araclar kapali, profil teklifi ve komut ipuclari kapali, dil tr; onay mesaji Turkce (locales/tr.yaml + echo_onay_tr eklentisi)."

# --- Studio gateway (Higgsfield images/audio): brand kit, shared folders, bearer secret ------------
bash "$HERE/studio-prepare.sh"

# --- Start Hermes -----------------------------------------------------------------------------
# The hermes service is the official image plus faster-whisper (hermes/Dockerfile, see the voice
# message check below). --pull fetches the newest official image; an unchanged one reuses the
# cached layer, so this is quick after the first build.
say "Hermes imaji indiriliyor ve sesli mesaj eki (faster-whisper) ekleniyor (ilk sefer birkac dakika surebilir)"
if compose build --pull hermes; then
  echo "Hermes imaji hazir (resmi imaj + faster-whisper)."
elif "${DOCKER[@]}" image inspect echo-hermes:local >/dev/null 2>&1; then
  echo "UYARI: Hermes imaji yeniden olusturulamadi (Docker Hub ya da PyPI'ya ulasilamadi olabilir); onceki imajla devam ediliyor."
  echo "  Sonra tekrar: bash $APP/deploy/oracle/update.sh"
else
  fail "Hermes imaji olusturulamadi (yukaridaki hataya bak). Internet baglantisini kontrol edip tekrar calistir."
fi
compose up -d studio hermes
for _ in $(seq 1 60); do
  if compose exec -T echo wget -qO- http://hermes:8090/health >/dev/null 2>&1; then break; fi
  sleep 3
done
if compose exec -T echo wget -qO- http://hermes:8090/health >/dev/null 2>&1; then
  echo "Hermes WhatsApp adaptoru calisiyor (sadece Echo'nun agindan erisilebilir)."
else
  echo "UYARI: http://hermes:8090/health henuz cevap vermiyor. Son loglar:"
  compose logs --tail 40 hermes || true
fi

# --- Logins (interactive) ---------------------------------------------------------------------
if [ -z "$SKIP_LOGIN" ]; then
  codex_default=E
  grep -q 'openai-codex' "$DATA/auth.json" 2>/dev/null && codex_default=h
  say "1/2 OpenAI Codex girisi (ChatGPT aboneliginle)"
  if [ "$codex_default" = h ]; then echo "Daha once giris yapilmis gorunuyor."; fi
  if ask_yes "Codex girisi simdi yapilsin mi?" "$codex_default"; then
    cat <<'EOF'

  Simdi ekranda bir ADRES ve bir KOD cikacak:
    1. Adresi telefonda ya da bilgisayarda tarayicida ac.
    2. ChatGPT hesabinla giris yap.
    3. Ekrandaki kodu gir ve izni onayla.
  Onaylayinca bu pencere kendiliginden devam eder (en fazla birkac dakika bekler).
  Kod kabul edilmezse: ChatGPT > Ayarlar > Guvenlik altinda Codex icin
  "cihaz kodu ile yetkilendirme" secenegini acip tekrar dene.

EOF
    if hermes auth add openai-codex; then
      cat <<EOF

  Codex girisi tamam. Simdi ChatGPT hesabinin kullanabildigi bir model sec:
    bash $HERE/hermes.sh model
  (Model secilmeden Hermes cevap veremez. Secimin bu kurulum tekrar calistiginda korunur.)

EOF
    else
      echo "UYARI: Codex girisi tamamlanmadi; sonra tekrar: bash $HERE/hermes.sh auth add openai-codex"
    fi
  fi

  mcp_default=E
  [ -f "$DATA/mcp-tokens/trypost.json" ] && mcp_default=h
  say "2/2 TryPost baglantisi (sosyal.marmaraai.com, MCP)"
  if [ "$mcp_default" = h ]; then echo "Daha once baglanmis gorunuyor."; fi
  if ask_yes "TryPost girisi simdi yapilsin mi?" "$mcp_default"; then
    cat <<'EOF'

  TryPost'un MCP sunucusu API anahtari kabul etmiyor; bir kerelik OAuth onayi gerekiyor:
    1. Ekranda cikan uzun "authorize" adresini tarayicida ac.
    2. sosyal.marmaraai.com'a giris yap, Marmara AI calisma alanini sec ve izin ver.
    3. Tarayici sonra "http://127.0.0.1:..../callback?code=..." adresine gidecek ve
       "baglanti kurulamadi" diyecek: bu normal.
    4. O sayfanin adres cubugundaki TAM adresi kopyala, bu pencereye yapistir, Enter'a bas.

EOF
    hermes mcp login trypost || echo "UYARI: TryPost girisi tamamlanmadi; sonra tekrar: bash $HERE/hermes.sh mcp login trypost"
  fi

  hf_default=E
  compose exec -T studio node --no-warnings src/studio/login.js --status 2>/dev/null | grep -q '^Bağlı\.' && hf_default=h
  say "3/3 Higgsfield baglantisi (gorsel ve ses uretimi; kredi harcar)"
  if [ "$hf_default" = h ]; then echo "Daha once baglanmis gorunuyor."; fi
  if ask_yes "Higgsfield girisi simdi yapilsin mi?" "$hf_default"; then
    cat <<'EOF'

  Higgsfield'in MCP sunucusu tarayicida bir kerelik OAuth onayi istiyor:
    1. Ekranda cikan "authorize" adresini tarayicida ac.
    2. Kulubun Higgsfield hesabiyla giris yap ve izin ver.
    3. Tarayici "http://127.0.0.1:8976/callback?code=..." adresine gidip "baglanti kurulamadi"
       diyecek: bu normal.
    4. Adres cubugundaki TAM adresi kopyala, bu pencereye yapistir, Enter'a bas.
  Anahtarlar sadece studio servisinde kalir; Hermes onlari hic gormez.

EOF
    compose exec studio node --no-warnings src/studio/login.js || echo "UYARI: Higgsfield girisi tamamlanmadi; sonra tekrar: bash $HERE/studio.sh login"
  fi
fi

# --- Config again (Hermes may have migrated it on first start), restart --------------------------
python3 -I "$HERE/configure.py" "$DATA/config.yaml"
restarted_at=$(date +%s)
compose restart studio hermes
# Ongoing chats replay the system prompt stored when they began; this makes each one rebuild it
# once from the new SOUL.md on its next message (history is kept).
if compose exec -T hermes hermes sessions refresh-prompts >/dev/null 2>&1; then
  echo "Acik sohbetler bir sonraki mesajda yeni SOUL.md ile devam edecek."
else
  echo "UYARI: sohbet istemleri yenilenemedi; sonra tekrar: bash $HERE/hermes.sh sessions refresh-prompts"
fi

# --- Did the Turkish approval card load? (status.json is written by the plugin when Hermes loads it) ---
plugin_ok=""
for _ in $(seq 1 20); do
  if [ -f "$PLUGIN_DST/status.json" ] && [ "$(jq -r '.time // 0' "$PLUGIN_DST/status.json" 2>/dev/null || echo 0)" -ge "$restarted_at" ]; then
    plugin_ok=$(jq -r '.ok' "$PLUGIN_DST/status.json")
    break
  fi
  sleep 3
done
if [ "$plugin_ok" = true ]; then
  echo "Onay mesaji: $(jq -r '.message' "$PLUGIN_DST/status.json")"
elif [ "$plugin_ok" = false ]; then
  echo "UYARI: $(jq -r '.message' "$PLUGIN_DST/status.json")"
  echo "  Onaylar yine calisir (Onayla/Vazgec ayni); sadece metin Ingilizce ve uzun kalir. Hermes'in yeni surumu"
  echo "  eklentinin sardigi kodu degistirmis olabilir: deploy/oracle/hermes/plugins/echo_onay_tr/__init__.py guncellenmeli."
else
  echo "UYARI: echo_onay_tr eklentisi Hermes acildiktan sonra durum yazmadi (yuklenmemis olabilir)."
  echo "  Onaylar yine calisir; metin Hermes'in kendi Ingilizce metni olur. Kontrol: bash $HERE/hermes.sh plugins list"
  echo "  ve ilk mesajdan sonra: cat $PLUGIN_DST/status.json"
fi
if [ -f "$LIMIT_DST/status.json" ] && [ "$(jq -r '.time // 0' "$LIMIT_DST/status.json" 2>/dev/null || echo 0)" -ge "$restarted_at" ]; then
  [ "$(jq -r '.ok' "$LIMIT_DST/status.json")" = true ] || printf 'UYARI: '
  echo "Limit mesaji: $(jq -r '.message' "$LIMIT_DST/status.json")"
else
  echo "UYARI: echo_limit_tr eklentisi Hermes acildiktan sonra durum yazmadi; limit dolunca Hermes'in kendi Ingilizce metni gider."
fi

# --- Voice messages: faster-whisper (local, free speech-to-text) ---------------------------------
# faster-whisper is baked into the hermes image (hermes/Dockerfile), into the venv the gateway runs
# from (/opt/hermes/.venv), so it survives container recreation and comes back with every image
# update. Hermes boots from a PM dependency generation under $DATA/installs instead when one is
# committed there (an opt-in extra or plugin dependency Hermes installed by itself); that one would
# lack faster-whisper, so the check looks at the environment Hermes actually selects. The Whisper
# model (stt.local.model in config.yaml) is fetched here once into HF_HOME
# (/opt/data/cache/huggingface, on the data volume), so the first voice message does not wait for it.
say "Sesli mesaj (yaziya cevirme) kontrolu"
stt_provider=- stt_model=small stt_compute=- stt_language=-
IFS=$'\t' read -r stt_provider stt_model stt_compute stt_language < <(python3 -I -c '
import sys, yaml
with open(sys.argv[1], encoding="utf-8") as handle:
    config = yaml.safe_load(handle) or {}
stt = config.get("stt") if isinstance(config.get("stt"), dict) else {}
local = stt.get("local") if isinstance(stt.get("local"), dict) else {}
print("\t".join(str(value) for value in (stt.get("provider") or "-", local.get("model") or "small",
                                          local.get("compute_type") or "-", stt.get("language") or "-")))
' "$DATA/config.yaml") || true
stt_check=$(compose exec -T -u hermes hermes /opt/hermes/.venv/bin/python -c '
import sys
from importlib.machinery import PathFinder
from pathlib import Path
sys.path.insert(0, "/opt/hermes")
try:
    import ctranslate2
    import faster_whisper
except Exception as exc:
    print(f"yok: {exc}")
    sys.exit(1)
try:
    from pm.environments import selected_venv, site_packages
    environment = selected_venv(Path("/opt/hermes"))
    site = site_packages(environment)
    if site.is_dir() and PathFinder.find_spec("faster_whisper", [str(site)]) is None:
        print(f"ortam: {environment}")
        sys.exit(2)
except Exception:
    pass  # another PM layout: the import above is the check
print(faster_whisper.__version__)
' 2>&1) && stt_rc=0 || stt_rc=$?
stt_status="KAPALI"
if [ "$stt_rc" = 0 ]; then
  if compose exec -T -u hermes hermes /opt/hermes/.venv/bin/python -c '
import sys
from faster_whisper.utils import download_model
download_model(sys.argv[1])
' "$stt_model" >/dev/null 2>&1; then
    stt_model_note="model $stt_model indirildi ($DATA/cache/huggingface)"
  else
    stt_model_note="UYARI: model $stt_model simdi indirilemedi (Hugging Face'e erisim?), ilk sesli mesajda tekrar denenir"
  fi
  if [ "$stt_provider" = local ]; then
    stt_status="ACIK"
    echo "Sesli mesaj: ACIK. WhatsApp sesli mesajlari VM'de yaziya cevrilir (faster-whisper ${stt_check##*$'\n'}, model $stt_model, $stt_compute, dil $stt_language)."
  else
    stt_status="saglayici $stt_provider"
    echo "Sesli mesaj: faster-whisper hazir ama config.yaml stt.provider '$stt_provider' (yerel degil); sesli mesajlar o saglayiciyla cevrilir."
  fi
  echo "  $stt_model_note"
elif [ "$stt_rc" = 2 ]; then
  echo "Sesli mesaj: KAPALI. Hermes kendi bagimlilik ortamiyla aciliyor (${stt_check#ortam: }) ve orada faster-whisper yok;"
  echo "  sesli mesajlar yaziya cevrilmez (yazili mesajlar calisir). Kontrol: bash $HERE/hermes.sh doctor"
else
  echo "Sesli mesaj: KAPALI. Hermes'te faster-whisper yuklenemiyor; sesli mesajlar yaziya cevrilmez (yazili mesajlar calisir)."
  echo "  Ayrinti: ${stt_check:-Hermes calismiyor olabilir}"
  echo "  Imaji yeniden olusturmak icin: bash $APP/deploy/oracle/update.sh"
fi

# --- Echo forwards to Hermes ------------------------------------------------------------------------
say "Echo -> Hermes yonlendirmesi"
if jq -e '.assistant.url' "$ECHO_CONFIG" >/dev/null 2>&1; then
  echo "$ECHO_CONFIG zaten assistant ayari iceriyor: $(jq -c '.assistant' "$ECHO_CONFIG")"
else
  tmp=$(mktemp "$ECHO_CONFIG.XXXXXX")
  jq --arg url "$ASSISTANT_URL" '.assistant = { url: $url, enabled: true }' "$ECHO_CONFIG" > "$tmp"
  chmod --reference="$ECHO_CONFIG" "$tmp" 2>/dev/null || true
  mv "$tmp" "$ECHO_CONFIG"
  echo "$ECHO_CONFIG: assistant -> $ASSISTANT_URL"
fi
compose up -d echo
compose restart echo   # re-reads config.json

cat <<EOF

================================================================
 Hermes hazir. Izinli numaradan WhatsApp'ta numaraya bir mesaj yaz
 (or. "Bu hafta planlanan gonderiler neler?").

 Echo'nun onay/gorus mesajlari ve onlara verilen cevaplar Echo'da kalir;
 geri kalan her sey Hermes'e gider.
 Sesli mesajin yaziya cevrilmesi: $stt_status

 Komutlar:
   Loglar        : bash $HERE/hermes.sh logs --follow
   Codex girisi  : bash $HERE/hermes.sh auth add openai-codex
   TryPost girisi: bash $HERE/hermes.sh mcp login trypost
   Higgsfield    : bash $HERE/studio.sh login   (durum: bash $HERE/studio.sh status)
   Model degistir: bash $HERE/hermes.sh model
   Ayarlari yenile: bash $HERE/setup-hermes.sh --skip-login
   Sohbeti sifirla: WhatsApp'ta /new yaz (gecmis silinir, yeni sohbet baslar)
================================================================
EOF
