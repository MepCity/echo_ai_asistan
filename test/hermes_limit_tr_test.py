"""Tests of the Hermes plugin deploy/oracle/hermes/plugins/echo_limit_tr against fake Hermes modules
shaped like hermes-agent's agent/turn_failure_copy.py, agent/turn_recovery.py, agent/status_output.py
and gateway/run_turn_persistence.py. Run by test/hermes-approval.test.js:
python3 -B -I test/hermes_limit_tr_test.py
"""

import sys
import tempfile
import types
import unittest
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "deploy" / "oracle" / "hermes" / "plugins"))

import echo_limit_tr as P  # noqa: E402

P.STATUS_FILE = Path(tempfile.mkdtemp()) / "status.json"
ISTANBUL = ZoneInfo("Europe/Istanbul")
NOTICE = "Your request was not processed. Send it again if you still want me to carry it out."
PARTIAL = "This turn did not complete. Some actions may already have run; verify their effects before resending."


def at(day, hour, minute):
    return datetime(2026, 12, day, hour, minute, tzinfo=ISTANBUL).timestamp()


def fake_hermes():
    """Fresh fake modules with Hermes' English copy."""
    copy = types.ModuleType("agent.turn_failure_copy")

    def exhausted_copy(reason, *, label, attempts, summary, reset_seconds=None, error=None):
        return f"{label} failed {attempts} attempts ({reason}). Send /retry.\n\nProvider said: {summary}"

    def limit_reset_copy(resets_at, now=None):
        return "" if resets_at <= (now or 0) else "Limit resets at 12:49 (in 2h 08m)."

    copy.exhausted_copy, copy.limit_reset_copy = exhausted_copy, limit_reset_copy
    recovery = types.ModuleType("agent.turn_recovery")
    recovery.exhausted_copy, recovery.limit_reset_copy = exhausted_copy, limit_reset_copy  # imported by name
    status = types.ModuleType("agent.status_output")

    class StatusOutputMixin:
        platform = "whatsapp_cloud"

        def __init__(self):
            self.buffer = []

        def _buffer_diagnostic_status(self, message):
            self.buffer.append(message)

    status.StatusOutputMixin = StatusOutputMixin
    persistence = types.ModuleType("gateway.run_turn_persistence")

    class GatewayTurnPersistenceMixin:
        def _hmwa_add_failed_turn_notice(self, response, notice):
            response = str(response or "").strip()
            return f"{response}\n\n{notice}" if response else notice

    persistence.GatewayTurnPersistenceMixin = GatewayTurnPersistenceMixin
    return copy, recovery, status, persistence


class CopyTests(unittest.TestCase):
    def test_reset_time_is_istanbul_time_with_the_wait(self):
        now = at(13, 13, 42)
        self.assertEqual(
            P.reset_text(at(13, 15, 50), now),
            "Limit saat 15:50 gibi yenilenecek (yaklaşık 2 sa 8 dk sonra). O saatten sonra mesajını tekrar gönder.",
        )
        self.assertIn("yarın saat 01:10 gibi", P.reset_text(at(14, 1, 10), now))
        self.assertIn("18.12 saat 09:00 gibi", P.reset_text(at(18, 9, 0), now))
        self.assertIn("(yaklaşık 3 dk sonra)", P.reset_text(now + 121, now))
        self.assertIn("(yaklaşık 2 sa sonra)", P.reset_text(now + 7200, now))
        self.assertEqual(P.reset_text(now - 1, now), "")
        self.assertEqual(P.reset_text(now, now), "")

    def test_no_exclamation_marks_or_cli_advice(self):
        text = " ".join([P.LIMIT_REACHED, P.NOT_PROCESSED, P.PARTIAL, P.reset_text(at(13, 15, 50), at(13, 13, 42))])
        for banned in ("!", "/retry", "/model", "hermes ", "Provider said"):
            self.assertNotIn(banned, text)


class WiringTests(unittest.TestCase):
    def setUp(self):
        self.copy, self.recovery, self.status, self.persistence = fake_hermes()
        self.ok, self.text = P.install(self.copy, self.recovery, self.status, self.persistence)

    def test_rate_limit_copy_is_turkish_in_both_modules(self):
        self.assertTrue(self.ok, self.text)
        for module in (self.copy, self.recovery):
            for reason in ("rate_limit", "upstream_rate_limit"):
                self.assertEqual(
                    module.exhausted_copy(reason, label="Codex", attempts=3, summary="HTTP 429", reset_seconds=7680),
                    P.LIMIT_REACHED,
                )
            self.assertIn("gibi yenilenecek", module.limit_reset_copy(at(13, 15, 50), at(13, 13, 42)))
            self.assertEqual(module.limit_reset_copy(5, 10), "")

    def test_other_failures_keep_hermes_copy(self):
        text = self.recovery.exhausted_copy("timeout", label="Codex", attempts=3, summary="slow")
        self.assertIn("Codex failed 3 attempts (timeout)", text)

    def test_whole_message_has_no_english_and_says_it_once(self):
        response = f"{self.recovery.exhausted_copy('rate_limit', label='C', attempts=3, summary='s')}\n\n" \
                   f"{self.recovery.limit_reset_copy(at(13, 15, 50), at(13, 13, 42))}"
        gateway = self.persistence.GatewayTurnPersistenceMixin()
        self.assertEqual(
            gateway._hmwa_add_failed_turn_notice(response, NOTICE),
            "Echo’nun yapay zekâ kullanım limiti doldu, bu yüzden isteğin işlenmedi.\n\n"
            "Limit saat 15:50 gibi yenilenecek (yaklaşık 2 sa 8 dk sonra). O saatten sonra mesajını tekrar gönder.",
        )

    def test_closing_notice_is_turkish_for_other_failures(self):
        gateway = self.persistence.GatewayTurnPersistenceMixin()
        self.assertEqual(gateway._hmwa_add_failed_turn_notice("Bağlantı kurulamadı.", NOTICE),
                         f"Bağlantı kurulamadı.\n\n{P.NOT_PROCESSED}")
        self.assertEqual(gateway._hmwa_add_failed_turn_notice("", NOTICE), P.NOT_PROCESSED)
        self.assertEqual(gateway._hmwa_add_failed_turn_notice("x", PARTIAL), f"x\n\n{P.PARTIAL}")
        self.assertEqual(gateway._hmwa_add_failed_turn_notice("x", "Another notice"), "x\n\nAnother notice")

    def test_retry_status_is_dropped_on_whatsapp_only(self):
        agent = self.status.StatusOutputMixin()
        agent._buffer_diagnostic_status("⏱️ Rate limited. Resets in ~2h 7m. Waiting 2.8s (attempt 2/3)...")
        agent._buffer_diagnostic_status("⏳ Retrying in 2.0s (attempt 1/3)...")
        self.assertEqual(agent.buffer, ["⏳ Retrying in 2.0s (attempt 1/3)..."])
        agent.platform = "cli"
        agent._buffer_diagnostic_status("⏱️ Rate limited. Waiting 2.8s (attempt 2/3)...")
        self.assertEqual(len(agent.buffer), 2)

    def test_wraps_once(self):
        wrapped = self.copy.exhausted_copy
        P.install(self.copy, self.recovery, self.status, self.persistence)
        self.assertIs(self.copy.exhausted_copy, wrapped)

    def test_a_failing_rewrite_falls_back_to_hermes(self):
        original = P.reset_text
        P.reset_text = lambda *a, **k: 1 / 0
        try:
            with self.assertLogs("echo_limit_tr", level="WARNING"):
                self.assertEqual(self.copy.limit_reset_copy(at(13, 15, 50), 1), "Limit resets at 12:49 (in 2h 08m).")
        finally:
            P.reset_text = original


class MissingCodeTests(unittest.TestCase):
    def test_a_hermes_without_one_function_keeps_the_rest_and_reports_it(self):
        copy, recovery, status, persistence = fake_hermes()
        del persistence.GatewayTurnPersistenceMixin._hmwa_add_failed_turn_notice
        with self.assertLogs("echo_limit_tr", level="WARNING"):
            ok, text = P.install(copy, recovery, status, persistence)
        self.assertFalse(ok)
        self.assertIn("closing notice", text)
        self.assertEqual(copy.exhausted_copy("rate_limit", label="C", attempts=3, summary="s"), P.LIMIT_REACHED)
        self.assertIn('"ok": false', P.STATUS_FILE.read_text(encoding="utf-8"))

    def test_register_never_raises_without_hermes(self):
        hooks = []
        ctx = types.SimpleNamespace(register_hook=lambda name, fn: hooks.append((name, fn)))
        with self.assertLogs("echo_limit_tr", level="WARNING"):
            P.register(ctx)
        self.assertEqual([name for name, _ in hooks], ["pre_tool_call"])
        with self.assertLogs("echo_limit_tr", level="WARNING"):
            self.assertIsNone(hooks[0][1](tool="x"))


if __name__ == "__main__":
    unittest.main()
