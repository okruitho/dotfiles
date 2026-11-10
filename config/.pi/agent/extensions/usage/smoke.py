import errno
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import subprocess
import tempfile
import termios
import time
from pathlib import Path


def read_until(master, marker, timeout=15):
    output = bytearray()
    end = time.monotonic() + timeout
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
        if marker in output:
            return bytes(output)
    raise AssertionError(f"Missing {marker!r}: {output.decode(errors='replace')}")


with tempfile.TemporaryDirectory(prefix="pi-usage-smoke-") as directory:
    root = Path(directory)
    extension = Path(__file__).parent.resolve()
    (root / "settings.json").write_text(
        json.dumps({"quietStartup": True, "theme": "dark"})
    )
    (root / "extensions").mkdir()
    (root / "extensions" / "usage").symlink_to(extension, target_is_directory=True)
    session_dir = root / "sessions" / "project"
    session_dir.mkdir(parents=True)
    now = int(time.time() * 1000) - 1000
    timestamp = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now / 1000)) + ".000Z"
    entries = [
        {
            "type": "session",
            "version": 3,
            "id": "usage-smoke",
            "timestamp": timestamp,
            "cwd": directory,
        },
        {
            "type": "message",
            "id": "fixture",
            "parentId": None,
            "timestamp": timestamp,
            "message": {
                "role": "assistant",
                "content": [],
                "provider": "test",
                "model": "test",
                "stopReason": "stop",
                "timestamp": now,
                "usage": {
                    "input": 100,
                    "output": 20,
                    "cacheRead": 300,
                    "cacheWrite": 40,
                    "totalTokens": 460,
                    "cost": {"total": 1.25},
                },
            },
        },
    ]
    (session_dir / "fixture.jsonl").write_text(
        "\n".join(json.dumps(entry) for entry in entries) + "\n"
    )
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
    process = subprocess.Popen(
        [
            str(Path.home() / ".pi/agent/bin/pi"),
            "--offline",
            "--no-context-files",
            "--no-skills",
            "--no-prompt-templates",
            "--no-themes",
            "--no-mcp",
            "--no-tools",
            "--no-session",
            "--tui-mode",
            os.environ.get("PI_USAGE_TUI_MODE", "fullscreen"),
            "--model",
            "openai/gpt-4o",
        ],
        cwd=directory,
        stdin=slave,
        stdout=slave,
        stderr=slave,
        start_new_session=True,
        env={
            **os.environ,
            "PI_CODING_AGENT_DIR": directory,
            "TERM": "xterm-256color",
            "COLORTERM": "truecolor",
        },
    )
    os.close(slave)
    try:
        read_until(master, b"\x1b]0;")
        os.write(master, b"/usage\r")
        output = read_until(master, b"In-flight responses are not included.")
        plain = re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]", b"", output)
        assert b"Token usage" in plain, plain.decode(errors="replace")
        assert re.search(rb"Total \(incl\. cache\):\s+460", plain), plain.decode(
            errors="replace"
        )
        assert re.search(rb"Spend \(USD\):\s+\$1\.25", plain), plain.decode(
            errors="replace"
        )
        os.write(master, b"/usage 0h\r")
        read_until(master, b"Positive decimals are accepted")
        os.write(master, b"/reload\r")
        read_until(master, b"Reloaded")
        os.write(master, b"/usage 1h\r")
        output = read_until(master, b"In-flight responses are not included.")
        assert b"last 1h" in output, output.decode(errors="replace")
        plain = re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]", b"", output)
        assert re.search(rb"Spend \(USD\):\s+\$1\.25", plain), plain.decode(
            errors="replace"
        )
        assert b"Could not read" not in output, output.decode(errors="replace")
        print(
            "PASS: global discovery, /usage, validation, /reload, and /usage 1h in installed Pi TUI"
        )
        print("No model request submitted; temporary session fixture only.")
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=3)
        os.close(master)
