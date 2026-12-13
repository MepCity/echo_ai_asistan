"""echo_limit_tr: Turkish WhatsApp copy when the model's usage limit is reached.

Why a plugin that wraps four functions: Hermes writes this copy as fixed English f-strings
(agent/turn_failure_copy.py) with CLI advice the team cannot follow on WhatsApp ("/retry",
"/model", "hermes fallback add"), shows the reset time in the container's clock (UTC), sends a
"Rate limited ... Waiting 2.8s (attempt 2/3)" line per retry, and closes with an English notice.
No locale key or setting changes any of it.

What it does, and nothing more:
  1. ``exhausted_copy`` for a rate limit: one Turkish sentence saying the limit is reached and the
     request was not processed;
  2. ``limit_reset_copy``: the reset time in Istanbul time, with the remaining wait, and "send it
     again after that";
  3. ``StatusOutputMixin._buffer_diagnostic_status``: drops the per-retry "Rate limited" line on
     WhatsApp (the final message says it once);
  4. ``GatewayTurnPersistenceMixin._hmwa_add_failed_turn_notice``: the closing notice in Turkish,
     left out when the Turkish limit message already says the request was not processed.
Retries, backoff, the stored transcript row and every other failure are untouched.

Fail-safe: each wrapper returns Hermes' own result when anything raises or the input is not the
expected one; a function Hermes no longer has is skipped. The outcome of loading is written to
status.json next to this file.
"""

import functools
import json
import logging
import time
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

logger = logging.getLogger("echo_limit_tr")

MARK = "__echo_limit_tr__"
STATUS_FILE = Path(__file__).resolve().parent / "status.json"
ZONE = "Europe/Istanbul"
RATE_LIMIT_REASONS = ("rate_limit", "upstream_rate_limit")
PLATFORM = "whatsapp_cloud"

LIMIT_REACHED = "Echo’nun yapay zekâ kullanım limiti doldu, bu yüzden isteğin işlenmedi."
NOT_PROCESSED = "İsteğin işlenmedi. Hâlâ istiyorsan tekrar gönder."
PARTIAL = "Bu istek tamamlanmadı. Bazı işlemler yapılmış olabilir; tekrar göndermeden önce sonucu kontrol et."
# Hermes' own closing notices (agent/turn_failure_copy.py), matched by their opening words.
_NOTICES = (("Your request was not processed.", NOT_PROCESSED), ("This turn did not complete.", PARTIAL))


# ---- the copy (pure) ------------------------------------------------------------------------------

def wait_text(seconds):
    """"2 sa 8 dk" / "45 dk", rounded up to the minute."""
    hours, minutes = divmod((int(seconds) + 59) // 60, 60)
    if hours and minutes:
        return f"{hours} sa {minutes} dk"
    return f"{hours} sa" if hours else f"{minutes} dk"


def reset_text(resets_at, now=None):
    """The reset line in Istanbul time; empty once the reset has passed."""
    now = time.time() if now is None else now
    remaining = resets_at - now
    if remaining <= 0:
        return ""
    zone = ZoneInfo(ZONE)
    at, today = datetime.fromtimestamp(resets_at, zone), datetime.fromtimestamp(now, zone)
    days = (at.date() - today.date()).days
    clock = at.strftime("%H:%M")
    when = f"saat {clock}" if days == 0 else f"yarın saat {clock}" if days == 1 else f"{at.strftime('%d.%m')} saat {clock}"
    return f"Limit {when} gibi yenilenecek (yaklaşık {wait_text(remaining)} sonra). O saatten sonra mesajını tekrar gönder."


def with_notice(response, notice):
    """The WhatsApp text of a failed turn: Hermes' closing notice in Turkish, or none after LIMIT_REACHED."""
    response = str(response or "").strip()
    if response.startswith(LIMIT_REACHED):
        return response
    for english, turkish in _NOTICES:
        if str(notice or "").startswith(english):
            return f"{response}\n\n{turkish}" if response else turkish
    return None


# ---- the wrappers ---------------------------------------------------------------------------------

def _guard(original, replacement):
    """replacement(*args, **kwargs) -> a value, or None for Hermes' own result. Never raises on its own."""
    @functools.wraps(original)
    def wrapped(*args, **kwargs):
        try:
            changed = replacement(*args, **kwargs)
        except Exception as exc:
            logger.warning("echo_limit_tr: Turkish copy failed, using Hermes' own: %s", exc)
            changed = None
        return original(*args, **kwargs) if changed is None else changed
    setattr(wrapped, MARK, True)
    return wrapped


def _exhausted(reason, *_args, **_kwargs):
    return LIMIT_REACHED if reason in RATE_LIMIT_REASONS else None


def _limit_reset(resets_at, now=None, *_args, **_kwargs):
    return reset_text(resets_at, now) or None


def _add_notice(_self, response, notice, *_args, **_kwargs):
    return with_notice(response, notice)


def _wrap_status(original):
    @functools.wraps(original)
    def buffer_status(self, message, *args, **kwargs):
        try:
            drop = getattr(self, "platform", None) == PLATFORM and str(message).startswith("⏱️ Rate limited.")
        except Exception:
            drop = False
        return None if drop else original(self, message, *args, **kwargs)
    setattr(buffer_status, MARK, True)
    return buffer_status


def _write_status(ok, text):
    try:
        STATUS_FILE.write_text(json.dumps({"ok": ok, "message": text, "time": int(time.time())}, ensure_ascii=False),
                               encoding="utf-8")
    except Exception:
        pass


def _patch(owner, name, wrap):
    """Wraps owner.name once. False when Hermes has no such callable."""
    target = getattr(owner, name, None)
    if not callable(target):
        return False
    if not getattr(target, MARK, False):
        setattr(owner, name, wrap(target))
    return True


def install(copy=None, recovery=None, status=None, persistence=None):
    """Wraps what this Hermes has. Returns (ok, text); never raises."""
    try:
        if copy is None:
            import agent.turn_failure_copy as copy  # noqa: PLC0415 (Hermes' modules, in its process)
        if recovery is None:
            import agent.turn_recovery as recovery  # noqa: PLC0415
        if status is None:
            import agent.status_output as status  # noqa: PLC0415
        if persistence is None:
            import gateway.run_turn_persistence as persistence  # noqa: PLC0415

        done, missing = [], []
        # turn_recovery imports both functions by name: wrap its copies as well as the owner's.
        for name, replacement in (("exhausted_copy", _exhausted), ("limit_reset_copy", _limit_reset)):
            wrap = functools.partial(_guard, replacement=replacement)
            found = [_patch(module, name, wrap) for module in (copy, recovery)]
            (done if all(found) else missing).append(name)
        mixin = getattr(status, "StatusOutputMixin", None)
        (done if _patch(mixin, "_buffer_diagnostic_status", _wrap_status) else missing).append("retry status")
        gateway = getattr(persistence, "GatewayTurnPersistenceMixin", None)
        wrap = functools.partial(_guard, replacement=_add_notice)
        (done if _patch(gateway, "_hmwa_add_failed_turn_notice", wrap) else missing).append("closing notice")

        if missing:
            raise LookupError(f"not found in this Hermes: {', '.join(missing)} (applied: {', '.join(done) or 'none'})")
        text = "Türkçe limit mesajı etkin."
        _write_status(True, text)
        logger.info("echo_limit_tr: %s", text)
        return True, text
    except Exception as exc:
        text = f"Türkçe limit mesajı tam UYGULANAMADI, eksik kısımda Hermes'in kendi (İngilizce) metni kullanılıyor: {exc}"
        _write_status(False, text)
        logger.warning("echo_limit_tr: %s", text)
        return False, text


def register(ctx):
    ok, _ = install()
    if ok:
        return
    # Hermes' modules may not be importable yet when plugins load: try once more on the first tool call.
    state = {"tried": False}

    def retry(**_kwargs):
        if not state["tried"]:
            state["tried"] = True
            install()
        return None

    try:
        ctx.register_hook("pre_tool_call", retry)
    except Exception as exc:
        logger.warning("echo_limit_tr: could not register the retry hook: %s", exc)
