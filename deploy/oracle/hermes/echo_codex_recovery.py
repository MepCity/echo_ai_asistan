"""Bounded recovery for Echo's Codex model call after a stale-history retry."""

import logging
import time

logger = logging.getLogger(__name__)
_PROVIDER = "openai-codex"
_ACCOUNT_CLAIM = "https://api.openai.com/auth"
_REBUILD_REASON = "echo_codex_clean_retry"


def _untouched_user_request(messages):
    """Require a pending user request and no subsequent assistant/tool effects."""
    for message in reversed(messages):
        if not isinstance(message, dict):
            return False
        role = message.get("role")
        if role == "user":
            return not message.get("tool_calls") and not message.get("tool_call_id")
        if role not in {"system", "developer"} or message.get("tool_calls"):
            return False
    return False


def _same_newer_credential(current, candidate, *, now):
    from hermes_cli.auth import _decode_jwt_claims

    old = _decode_jwt_claims(current)
    new = _decode_jwt_claims(candidate)
    old_account = old.get(_ACCOUNT_CLAIM)
    new_account = new.get(_ACCOUNT_CLAIM)
    old_account = old_account if isinstance(old_account, dict) else {}
    new_account = new_account if isinstance(new_account, dict) else {}
    issued_before = old.get("iat")
    issued_after = new.get("iat")
    expiry = new.get("exp")
    return (
        bool(old.get("iss") and old.get("sub"))
        and old.get("iss") == new.get("iss")
        and old.get("sub") == new.get("sub")
        and old.get("aud") == new.get("aud")
        and old_account.get("chatgpt_account_id") == new_account.get("chatgpt_account_id")
        and type(issued_before) in (int, float)
        and type(issued_after) in (int, float)
        and type(expiry) in (int, float)
        and issued_before < issued_after <= now + 30
        and expiry > now
    )


def _stored_rotation(agent, *, now):
    """Read the token already written for this exact pool row; never refresh it."""
    credential_id = getattr(agent, "_credential_pool_entry_id", None)
    pool = getattr(agent, "_credential_pool", None)
    if not credential_id or getattr(pool, "provider", None) != _PROVIDER:
        return None

    from hermes_cli.auth import read_credential_pool

    base_url = agent.base_url.rstrip("/")
    for row in read_credential_pool(_PROVIDER):
        if (
            not isinstance(row, dict)
            or row.get("id") != credential_id
            or row.get("last_status") in {"dead", "exhausted"}
            or str(row.get("base_url") or base_url).rstrip("/") != base_url
        ):
            continue
        candidate = row.get("access_token")
        if isinstance(candidate, str) and _same_newer_credential(agent.api_key, candidate, now=now):
            return candidate
    return None


def _known_expired(token, *, now):
    from hermes_cli.auth import _decode_jwt_claims

    expiry = _decode_jwt_claims(token).get("exp")
    return type(expiry) in (int, float) and expiry <= now


def recover_after_codex_replay(agent, api_error, retry, messages, api_messages):
    """Restart this model call once with a fresh client and no encrypted replay.

    OAuth rotation remains owned by Hermes. An already rotated matching row is
    adopted before recreating the client, without spending another refresh grant.
    The caller has finished its normal replay strip and supplies the current
    transcript, so this never replays a WhatsApp turn or an executed tool.
    """
    from agent.route_verdicts import route_visit
    from agent.turn_recovery_codex import _is_codex_token_expired

    if (
        getattr(agent, "provider", None) != _PROVIDER
        or getattr(agent, "api_mode", None) != "codex_responses"
        or getattr(agent, "_interrupt_requested", False)
        or getattr(retry, "echo_codex_clean_retry_attempted", False)
        or retry.invalid_encrypted_content_retry_visit != route_visit(agent)
        or not _is_codex_token_expired(agent, api_error)
        or not _untouched_user_request(messages)
    ):
        return False

    retry.echo_codex_clean_retry_attempted = True
    now = time.time()
    try:
        candidate = _stored_rotation(agent, now=now)
    except Exception:
        # Credentials can be unreadable during a local disk error. Continue with
        # the in-memory binding without printing store contents or tokens.
        logger.warning("Echo Codex could not read the bound credential rotation")
        candidate = None

    if candidate is not None:
        previous_key, previous_url = agent.api_key, agent.base_url
        if not agent._adopt_openai_credentials(candidate, agent.base_url, reason=_REBUILD_REASON):
            # Upstream updates the credential fields before trying to replace the client.
            # Keep those fields paired with the old client if construction failed.
            agent.api_key, agent.base_url = previous_key, previous_url
            agent._sync_client_kwargs_credentials()
            return False
    else:
        if _known_expired(agent.api_key, now=now):
            return False
        agent._sync_client_kwargs_credentials()
        if not agent._replace_primary_openai_client(reason=_REBUILD_REASON):
            return False

    agent._disable_codex_reasoning_replay(messages, keep_replay=False)
    for message in api_messages if isinstance(api_messages, list) else ():
        if isinstance(message, dict):
            message.pop("codex_reasoning_items", None)
    logger.info(
        "Echo Codex clean retry after replay rejection (adopted_bound_rotation=%s)",
        candidate is not None,
    )
    return True


def codex_auth_failure_copy(agent, error, messages, current_turn_user_idx):
    """Report terminal WhatsApp failures without guessing the effects of a tool."""
    if (
        getattr(agent, "provider", None) != _PROVIDER
        or getattr(agent, "platform", None) != "whatsapp_cloud"
        or getattr(error, "status_code", None) != 401
    ):
        return None

    error_context = agent._extract_api_error_context(error)
    reason = error_context.get("reason")
    reauth_required = reason in ("invalid_grant", "token_revoked", "token_invalidated", "refresh_token_reused")
    no_tool_activity = (
        type(current_turn_user_idx) is int
        and 0 <= current_turn_user_idx < len(messages)
        and isinstance(messages[current_turn_user_idx], dict)
        and messages[current_turn_user_idx].get("role") == "user"
        and _untouched_user_request(messages[current_turn_user_idx:])
    )
    logger.warning(
        "Echo Codex terminal auth failure (reauth_required=%s, no_tool_activity=%s)",
        reauth_required,
        no_tool_activity,
    )
    if not no_tool_activity:
        return "İsteği tamamlayamadım. Tekrar göndermeden önce işlemin sonucunu TryPost panelinden kontrol et."
    if reauth_required:
        return "Echo’nun model bağlantısı yeniden giriş gerektiriyor. TryPost’a gönderi komutu iletilmedi."
    return "Echo’nun model bağlantısı bu isteği işleyemedi. TryPost’a gönderi komutu iletilmedi. Tekrar deneyebilirsin."
