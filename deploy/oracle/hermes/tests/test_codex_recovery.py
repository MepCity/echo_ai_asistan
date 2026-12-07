import base64
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from echo_codex_recovery import codex_auth_failure_copy, recover_after_codex_replay
from install_codex_recovery import patch_failure_copy, patch_recovery


def token(*, subject="same-user", account="same-workspace", issued=10, expires=1000):
    claims = {
        "sub": subject, "iss": "https://auth.openai.com", "aud": ["https://api.openai.com/v1"],
        "iat": issued, "exp": expires, "https://api.openai.com/auth": {"chatgpt_account_id": account},
    }
    payload = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode()
    return f"synthetic.{payload}.unused"


def stub_module(name, **members):
    module = ModuleType(name)
    vars(module).update(members)
    return module


def strip(messages, *, keep_replay):
    assert keep_replay is False
    for message in messages:
        message.pop("codex_reasoning_items", None)


class CodexRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.messages = [
            {"role": "assistant", "content": "Önceki metin", "codex_reasoning_items": ["sealed"]},
            {"role": "user", "content": "Son gönderiyi göster"},
        ]
        self.request = [dict(m) for m in self.messages]
        self.original_token = token()
        self.rows = []
        self.retry = SimpleNamespace(invalid_encrypted_content_retry_visit=0)
        self.error = SimpleNamespace(status_code=401, reason="token_expired")
        self.agent = SimpleNamespace(
            provider="openai-codex",
            api_mode="codex_responses",
            base_url="https://chatgpt.com/backend-api/codex",
            api_key=self.original_token,
            _credential_pool_entry_id="entry",
            _credential_pool=SimpleNamespace(provider="openai-codex"),
            _adopt_openai_credentials=Mock(return_value=True),
            _replace_primary_openai_client=Mock(return_value=True),
            _sync_client_kwargs_credentials=Mock(),
            _disable_codex_reasoning_replay=Mock(side_effect=strip),
        )
        modules = {
            "agent.route_verdicts": stub_module("agent.route_verdicts", route_visit=lambda agent: 0),
            "agent.turn_recovery_codex": stub_module(
                "agent.turn_recovery_codex",
                _is_codex_token_expired=lambda agent, e: e.status_code == 401 and e.reason == "token_expired",
            ),
            "hermes_cli.auth": stub_module(
                "hermes_cli.auth",
                read_credential_pool=lambda provider: self.rows,
                _decode_jwt_claims=lambda value: json.loads(base64.urlsafe_b64decode(value.split(".")[1])),
            ),
        }
        self.enterContext(patch.dict(sys.modules, modules))
        self.enterContext(patch("echo_codex_recovery.time.time", return_value=100))

    def recover(self):
        return recover_after_codex_replay(self.agent, self.error, self.retry, self.messages, self.request)

    def test_retry_rebuilds_client_preserves_text_and_strips_both_message_lists_once(self):
        self.assertTrue(self.recover())
        self.agent._sync_client_kwargs_credentials.assert_called_once()
        self.agent._replace_primary_openai_client.assert_called_once_with(reason="echo_codex_clean_retry")
        self.assertEqual(self.messages, self.request)
        self.assertEqual(self.messages[0]["content"], "Önceki metin")
        self.assertEqual(self.messages[-1]["content"], "Son gönderiyi göster")
        self.assertNotIn("codex_reasoning_items", self.request[0])
        self.assertFalse(self.recover())
        self.agent._replace_primary_openai_client.assert_called_once()

    def test_adopts_current_rows_newer_token_without_second_rotation_or_credential_swap(self):
        fresh = token(issued=90)
        self.rows = [{"id": "entry", "access_token": fresh}]
        self.assertTrue(self.recover())
        self.agent._adopt_openai_credentials.assert_called_once_with(
            fresh, self.agent.base_url, reason="echo_codex_clean_retry",
        )
        self.agent._replace_primary_openai_client.assert_not_called()

    def test_adopts_current_rows_rotation_when_the_wire_token_expired(self):
        self.agent.api_key = token(expires=90)
        fresh = token(issued=91)
        self.rows = [{"id": "entry", "access_token": fresh}]
        self.assertTrue(self.recover())
        self.agent._adopt_openai_credentials.assert_called_once()

    def test_defers_known_expired_token_to_upstream_authentication(self):
        self.agent.api_key = token(expires=90)
        self.assertFalse(self.recover())
        self.agent._replace_primary_openai_client.assert_not_called()

    def test_does_not_adopt_another_account_or_workspace_or_an_expired_bearer(self):
        self.rows = [
            {"id": "another", "access_token": token(issued=90)},
            {"id": "entry", "access_token": token(issued=90), "base_url": "https://another.invalid"},
            {"id": "entry", "access_token": token(subject="another-user", issued=90)},
            {"id": "entry", "access_token": token(account="another-workspace", issued=90)},
            {"id": "entry", "access_token": token(issued=90), "last_status": "dead"},
            {"id": "entry", "access_token": token(issued=80, expires=90)},
        ]
        self.assertTrue(self.recover())
        self.agent._adopt_openai_credentials.assert_not_called()
        self.agent._replace_primary_openai_client.assert_called_once()

    def test_prior_tool_activity_blocks_echo_retry(self):
        self.messages += [
            {"role": "assistant", "tool_calls": [{"id": "publish"}]},
            {"role": "tool", "tool_call_id": "publish", "content": "outcome unavailable"},
        ]
        self.assertFalse(self.recover())
        self.agent._replace_primary_openai_client.assert_not_called()

    def test_ordinary_auth_errors_and_other_providers_follow_upstream_recovery(self):
        self.retry.invalid_encrypted_content_retry_visit = None
        self.assertFalse(self.recover())
        self.retry.invalid_encrypted_content_retry_visit = 0
        self.error.reason = "invalid_grant"
        self.assertFalse(self.recover())
        self.error.reason = "token_expired"
        self.agent.provider = "xai-oauth"
        self.assertFalse(self.recover())
        self.agent._replace_primary_openai_client.assert_not_called()

    def test_failed_client_rebuild_does_not_schedule_extra_retry(self):
        self.agent._replace_primary_openai_client.return_value = False
        self.assertFalse(self.recover())
        self.assertFalse(self.recover())
        self.agent._replace_primary_openai_client.assert_called_once()
        self.agent._disable_codex_reasoning_replay.assert_not_called()

    def test_failed_adoption_keeps_old_client_and_credential_paired(self):
        self.rows = [{"id": "entry", "access_token": token(issued=90)}]

        def fail_rebuild(fresh, url, *, reason):
            self.agent.api_key, self.agent.base_url = fresh, url
            return False

        self.agent._adopt_openai_credentials.side_effect = fail_rebuild
        self.assertFalse(self.recover())
        self.assertEqual(self.agent.api_key, self.original_token)
        self.agent._sync_client_kwargs_credentials.assert_called_once()
        self.agent._disable_codex_reasoning_replay.assert_not_called()

    def test_whatsapp_failure_copy_distinguishes_no_tool_from_an_uncertain_publish(self):
        self.agent.platform = "whatsapp_cloud"
        self.agent._extract_api_error_context = lambda error: {"reason": error.reason}
        with self.assertLogs("echo_codex_recovery", level="WARNING") as log:
            text = codex_auth_failure_copy(self.agent, self.error, self.messages, 1)
            self.assertIn("gönderi komutu iletilmedi", text)
            self.error.reason = "token_revoked"
            text = codex_auth_failure_copy(self.agent, self.error, self.messages, 1)
            self.assertIn("yeniden giriş", text)
            self.messages.append({"role": "assistant", "tool_calls": [{"id": "publish"}]})
            text = codex_auth_failure_copy(self.agent, self.error, self.messages, 1)
            self.assertIn("kontrol et", text)
            self.assertNotIn("iletilmedi", text)
            text = codex_auth_failure_copy(self.agent, self.error, self.messages, None)
            self.assertIn("kontrol et", text)
        self.assertIn("reauth_required=True", "\n".join(log.output))
        self.assertNotIn(self.original_token, "\n".join(log.output))
        self.agent.platform = "terminal"
        self.assertIsNone(codex_auth_failure_copy(self.agent, self.error, self.messages, 1))


class HookInstallationTests(unittest.TestCase):
    def test_terminal_copy_hook_installs_once_before_partial_delivery_formatting(self):
        source = (
            "def nonretryable_client_error_result(*, current_turn_user_idx):\n"
            "    _final_response = 'failed'\n"
            "    _final_response, _keep_partial = _with_delivered_partial(_final_response, delivered)\n"
            "    return _final_response\n"
        )
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "turn_recovery.py"
            target.write_text(source)
            patch_failure_copy(target)
            updated = target.read_text()
            patch_failure_copy(target)
            self.assertEqual(target.read_text(), updated)
            self.assertLess(updated.index("import codex_auth_failure_copy"), updated.index("_with_delivered_partial"))

    def test_inserts_hook_once_after_existing_codex_replay_branch(self):
        source = (
            "def recover_after_classification(agent, api_error, classified, _retry, messages, api_messages):\n"
            "    if _is_codex_token_expired(agent, api_error) and _recover_stale_codex_reasoning(\n"
            "        agent, _retry, messages, api_messages\n"
            "    ):\n"
            "        return True, False\n"
            "    return False, False\n"
        )
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "turn_recovery.py"
            target.write_text(source)
            patch_recovery(target)
            updated = target.read_text()
            patch_recovery(target)
            self.assertEqual(target.read_text(), updated)
            self.assertEqual(updated.count("from agent.echo_codex_recovery import"), 1)
            self.assertLess(updated.index("return True, False"), updated.index("from agent.echo_codex"))
            compile(updated, str(target), "exec")

    def test_rejects_unrecognized_hermes_source_without_writing(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "turn_recovery.py"
            source = "def recover_after_classification():\n    return False, False\n"
            target.write_text(source)
            with self.assertRaisesRegex(ValueError, "compatible Codex replay branch"):
                patch_recovery(target)
            self.assertEqual(target.read_text(), source)


if __name__ == "__main__":
    unittest.main()
