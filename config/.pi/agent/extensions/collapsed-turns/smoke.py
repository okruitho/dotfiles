import errno
import fcntl
import json
import os
from pathlib import Path
import pty
import select
import signal
import struct
import subprocess
import tempfile
import termios
import time


def read_for(master, seconds):
    output = bytearray()
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        ready, _, _ = select.select([master], [], [], max(0, end - time.monotonic()))
        if not ready:
            break
        try:
            chunk = os.read(master, 65536)
        except OSError as error:
            if error.errno == errno.EIO:
                break
            raise
        if not chunk:
            break
        output.extend(chunk)
    return bytes(output)


with tempfile.TemporaryDirectory(prefix="pi-collapsed-turns-") as directory:
    root = Path(directory)
    (root / "settings.json").write_text(json.dumps({"quietStartup": True, "hideThinkingBlock": True}))
    timestamp = "2026-10-23T12:00:00.000Z"
    usage = {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0,
             "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0}}
    metadata = {"role": "assistant", "api": "openai-responses", "provider": "openai", "model": "gpt-4o",
                "usage": usage, "timestamp": 1792756800000}
    messages = [
        {"role": "user", "content": [{"type": "text", "text": "SMOKE_QUESTION"}], "timestamp": 1792756800000},
        {**metadata, "content": [{"type": "thinking", "thinking": "SMOKE_HIDDEN_THINKING"},
                                 {"type": "text", "text": "SMOKE_HIDDEN_PROGRESS"},
                                 {"type": "toolCall", "id": "smoke-tool", "name": "bash",
                                  "arguments": {"command": "printf compact-smoke"}}], "stopReason": "toolUse"},
        {"role": "toolResult", "toolCallId": "smoke-tool", "toolName": "bash",
         "content": [{"type": "text", "text": "SMOKE_TOOL_OUTPUT"}], "isError": False, "timestamp": 1792756800000},
        {**metadata, "content": [{"type": "thinking", "thinking": "SMOKE_FINAL_THINKING"},
                                 {"type": "text", "text": "SMOKE_FINAL_ANSWER"}], "stopReason": "stop"},
    ]
    entries = [{"type": "session", "version": 3, "id": "collapsed-turns-smoke", "timestamp": timestamp, "cwd": directory}]
    parent = None
    for index, message in enumerate(messages):
        entry_id = f"smoke-{index}"
        entries.append({"type": "message", "id": entry_id, "parentId": parent, "timestamp": timestamp, "message": message})
        parent = entry_id
    session = root / "fixture.jsonl"
    session.write_text("\n".join(json.dumps(entry) for entry in entries) + "\n")

    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
    extension_args = [] if os.environ.get("PI_COLLAPSED_BASELINE") else ["--extension", str(Path(__file__).parent)]
    process = subprocess.Popen(
        [str(Path.home() / ".pi/agent/bin/pi"), "--offline", "--no-extensions", "--no-context-files",
         "--no-skills", "--no-prompt-templates", "--no-themes", *extension_args,
         "--session", str(session)],
        cwd=directory, stdin=slave, stdout=slave, stderr=slave, start_new_session=True,
        env={**os.environ, "TERM": "xterm-256color", "COLORTERM": "truecolor"},
    )
    os.close(slave)
    try:
        startup = read_for(master, 10)
        assert process.poll() is None, startup.decode(errors="replace")
        assert b"SMOKE_QUESTION" in startup, startup.decode(errors="replace")
        assert b"SMOKE_FINAL_ANSWER" in startup, startup.decode(errors="replace")
        assert b"1 tool call" in startup, startup.decode(errors="replace")
        for marker in [b"SMOKE_HIDDEN_THINKING", b"SMOKE_HIDDEN_PROGRESS", b"SMOKE_TOOL_OUTPUT", b"SMOKE_FINAL_THINKING"]:
            assert marker not in startup, f"initially visible: {marker!r}"
        os.write(master, b"\x0f")
        expanded = read_for(master, 1)
        assert b"compact-smoke" in expanded, expanded.decode(errors="replace")
        for marker in [b"SMOKE_HIDDEN_THINKING", b"SMOKE_TOOL_OUTPUT", b"SMOKE_FINAL_THINKING"]:
            assert marker not in expanded, f"expanded too far: {marker!r}"
        os.write(master, b"\x0f")
        detailed = read_for(master, 1)
        assert b"SMOKE_HIDDEN_THINKING" in detailed, detailed.decode(errors="replace")
        assert b"SMOKE_TOOL_OUTPUT" in detailed, detailed.decode(errors="replace")
        os.write(master, b"\x0f")
        read_for(master, 0.5)
        os.write(master, b"/reload\r")
        reloaded = read_for(master, 3)
        assert process.poll() is None, reloaded.decode(errors="replace")
        assert b"Failed to load" not in reloaded, reloaded.decode(errors="replace")
        os.write(master, b"\x0f")
        after_reload = read_for(master, 1)
        assert b"compact-smoke" in after_reload, after_reload.decode(errors="replace")
        assert b"SMOKE_HIDDEN_THINKING" not in after_reload, after_reload.decode(errors="replace")
        assert b"SMOKE_TOOL_OUTPUT" not in after_reload, after_reload.decode(errors="replace")
        os.write(master, b"\x0f")
        details_after_reload = read_for(master, 1)
        assert b"SMOKE_HIDDEN_THINKING" in details_after_reload, details_after_reload.decode(errors="replace")
        assert b"SMOKE_TOOL_OUTPUT" in details_after_reload, details_after_reload.decode(errors="replace")
        os.write(master, b"\x04")
        shutdown = read_for(master, 2)
        assert process.wait(timeout=3) == 0, shutdown.decode(errors="replace")
        assert b"TypeError" not in shutdown, shutdown.decode(errors="replace")
        print("PASS: installed Pi TUI cycles summary → compact calls → details; /reload and exit work")
        print("No model request submitted; temporary fixture only.")
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=3)
        os.close(master)
