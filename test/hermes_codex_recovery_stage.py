"""Exercise the installed Hermes image against a loopback Codex Responses server."""

import argparse
import base64
import json
import os
import socket
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class CodexServer(ThreadingHTTPServer):
    def __init__(self, *, reject_clean_retry):
        super().__init__(("127.0.0.1", 0), CodexHandler)
        self.calls = []
        self.before_401 = None
        self.reject_clean_retry = reject_clean_retry


class CodexHandler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.calls.append((self.path, self.headers.get("Authorization"), payload))
        attempt = len(self.server.calls)
        if attempt <= 2 or self.server.reject_clean_retry:
            if attempt == 2 and self.server.before_401 is not None:
                self.server.before_401()
            code = "invalid_encrypted_content" if attempt == 1 else "token_expired"
            response = {"error": {"code": code, "message": code, "type": "invalid_request_error"}}
            self.respond(400 if attempt == 1 else 401, "application/json", json.dumps(response))
            return
        result = {
            "id": "resp_stage",
            "object": "response",
            "created_at": 1,
            "model": "gpt-6.2-sol",
            "status": "completed",
            "output": [
                {
                    "type": "message",
                    "id": "msg_stage",
                    "role": "assistant",
                    "status": "completed",
                    "content": [{"type": "output_text", "text": "Stage recovery succeeded.", "annotations": []}],
                }
            ],
            "usage": {"input_tokens": 10, "output_tokens": 4, "total_tokens": 14},
        }
        item = result["output"][0]
        events = [
            {"type": "response.output_item.added", "output_index": 0, "item": item},
            {"type": "response.output_item.done", "output_index": 0, "item": item},
            {"type": "response.completed", "response": result},
        ]
        body = "".join(
            f"event: {event['type']}\ndata: {json.dumps(dict(event, sequence_number=index))}\n\n"
            for index, event in enumerate(events, start=1)
        )
        body += "data: [DONE]\n\n"
        self.respond(200, "text/event-stream", body)

    def respond(self, status, content_type, body):
        encoded = body.encode()
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)


def stage_token(issued_at):
    claims = {
        "iss": "https://auth.openai.com",
        "sub": "stage-user",
        "aud": ["https://api.openai.com/v1"],
        "iat": issued_at,
        "exp": issued_at + 1800,
        "https://api.openai.com/auth": {"chatgpt_account_id": "stage-account"},
    }
    payload = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
    return f"e30.{payload}.stage"


def check_recovery(server, *, rotate):
    from agent.credential_pool import CredentialPool, PooledCredential
    from hermes_cli.auth import write_credential_pool
    from run_agent import AIAgent

    endpoint = f"http://chatgpt.com:{server.server_port}/backend-api/codex"
    current_token = fresh_token = "stage-token"
    pool = None
    if rotate:
        now = int(time.time())
        current_token, fresh_token = stage_token(now - 600), stage_token(now - 5)
        entry = PooledCredential(
            id="stage-codex", provider="openai-codex", label="Stage Codex",
            auth_type="oauth", priority=0, source="manual:device_code", access_token=current_token,
            base_url=endpoint,
        )
        pool = CredentialPool("openai-codex", [entry])

        def store_rotation():
            write_credential_pool("openai-codex", [{
                "id": entry.id, "access_token": fresh_token, "base_url": endpoint,
            }])

        server.before_401 = store_rotation

    agent = AIAgent(
        model="gpt-6.2-sol",
        provider="openai-codex",
        api_mode="codex_responses",
        base_url=endpoint,
        api_key=current_token,
        credential_pool=pool,
        platform="whatsapp_cloud",
        enabled_toolsets=[],
        quiet_mode=True,
        skip_memory=True,
        skip_background_review=True,
        skip_context_files=True,
        max_iterations=4,
    )
    old_context = "The design to look up is named Stage Reel."
    question = "What is the design called?"
    history = [
        {"role": "user", "content": "Remember this test design."},
        {
            "role": "assistant",
            "content": old_context,
            "codex_reasoning_items": [{
                "type": "reasoning",
                "id": "rs_stage",
                "encrypted_content": "stale-stage-reasoning",
                "_issuer_kind": "codex_backend",
                "_issuer_model": agent.model,
            }],
        },
    ]
    result = agent.run_conversation(question, conversation_history=history)
    return result, old_context, question, [current_token, current_token, fresh_token]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--expect-baseline-failure", action="store_true")
    modes.add_argument("--rotate", action="store_true")
    modes.add_argument("--reject-clean-retry", action="store_true")
    args = parser.parse_args()
    if socket.gethostbyname("chatgpt.com") != "127.0.0.1":
        raise SystemExit("Run inside network-isolated Docker with --add-host chatgpt.com:127.0.0.1")
    with (
        tempfile.TemporaryDirectory(prefix="echo-hermes-stage-") as sandbox,
        CodexServer(reject_clean_retry=args.reject_clean_retry) as server,
    ):
        os.environ["HERMES_HOME"] = sandbox
        os.environ["NO_PROXY"] = "chatgpt.com"
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            result, context, question, tokens = check_recovery(server, rotate=args.rotate)
            expected_attempts = 2 if args.expect_baseline_failure else 3
            assert len(server.calls) == expected_attempts, f"expected {expected_attempts} model attempts, got {len(server.calls)}"
            for (path, authorization, request), token in zip(server.calls, tokens):
                serialized = json.dumps(request)
                assert path.endswith("/responses"), path
                assert authorization == f"Bearer {token}", "unexpected token generation in the HTTP header"
                assert context in serialized and question in serialized, "conversation context was lost"
            assert "stale-stage-reasoning" in json.dumps(server.calls[0][2]), "test did not exercise stale reasoning"
            assert "stale-stage-reasoning" not in json.dumps(server.calls[-1][2]), "retry replayed stale reasoning"
            if args.expect_baseline_failure:
                assert result["failed"], result
                print("PASS: unmodified Hermes stopped after 400 → 401")
            elif args.reject_clean_retry:
                assert result["failed"], result
                assert "TryPost’a gönderi komutu iletilmedi." in result["final_response"], result
                print("PASS: persistent 401 stopped after one clean retry and reported no TryPost command")
            else:
                assert result["final_response"] == "Stage recovery succeeded.", result
                rotation = " using the newer stored token on the wire" if args.rotate else ""
                print(f"PASS: staged Hermes recovered from 400 → 401{rotation} with the conversation intact")
        finally:
            server.shutdown()
            thread.join()
