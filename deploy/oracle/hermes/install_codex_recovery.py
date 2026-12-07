"""Install the Echo recovery hook into a compatible Hermes source image."""

import argparse
import ast
from pathlib import Path
import shutil


HOOK_MODULE = "agent.echo_codex_recovery"
HOOK_FUNCTION = "recover_after_codex_replay"
# Insert immediately after the existing replay-rejection branch, before the
# credential pool can mark a healthy OAuth grant unavailable for stale history.
HOOK = """\
    from agent.echo_codex_recovery import recover_after_codex_replay
    if recover_after_codex_replay(agent, api_error, _retry, messages, api_messages):
        return True, False

"""


def patch_recovery(path):
    source = path.read_text(encoding="utf-8")
    tree = ast.parse(source, filename=str(path))
    recovery = next(
        (node for node in tree.body if isinstance(node, ast.FunctionDef)
         and node.name == "recover_after_classification"),
        None,
    )
    if recovery is None:
        raise ValueError("Hermes has no recover_after_classification function")
    if any(
        isinstance(node, ast.ImportFrom) and node.module == HOOK_MODULE
        and any(alias.name == HOOK_FUNCTION for alias in node.names)
        for node in recovery.body
    ):
        if source.count(HOOK) != 1:
            raise ValueError("Hermes contains a different Echo Codex recovery hook")
        return

    def calls(node):
        return {
            sub.func.id for sub in ast.walk(node)
            if isinstance(sub, ast.Call) and isinstance(sub.func, ast.Name)
        }

    strip_branches = [
        node for node in recovery.body
        if isinstance(node, ast.If)
        and {"_is_codex_token_expired", "_recover_stale_codex_reasoning"} <= calls(node.test)
    ]
    if len(strip_branches) != 1:
        raise ValueError("Hermes does not have exactly one compatible Codex replay branch")
    strip_branch = strip_branches[0]
    lines = source.splitlines(keepends=True)
    insertion = strip_branch.end_lineno
    updated = "".join(lines[:insertion] + ["\n", HOOK] + lines[insertion:])
    compile(updated, str(path), "exec")
    path.write_text(updated, encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("hermes_root", type=Path)
    root = parser.parse_args().hermes_root
    patch_recovery(root / "agent" / "turn_recovery.py")
    shutil.copyfile(Path(__file__).with_name("echo_codex_recovery.py"), root / "agent" / "echo_codex_recovery.py")


if __name__ == "__main__":
    main()
