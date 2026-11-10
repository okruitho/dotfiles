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
    return re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", output.decode(errors="replace"))


with tempfile.TemporaryDirectory(prefix="pi-global-models-") as directory:
    root = Path(directory)
    agent = root / "agent"
    agent.mkdir()
    (agent / "settings.json").write_text(json.dumps({"quietStartup": True}))
    (agent / "models.json").write_text(
        json.dumps(
            {
                "providers": {
                    "smoke": {
                        "baseUrl": "http://127.0.0.1:1/v1",
                        "api": "openai-completions",
                        "apiKey": "smoke-only",
                        "models": [
                            {"id": "global.smoke-alpha", "name": "Alpha"},
                            {"id": "us.smoke-regional", "name": "Regional"},
                        ],
                    },
                },
            }
        )
    )
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
    process = subprocess.Popen(
        [
            str(Path.home() / ".pi/agent/bin/pi"),
            "--offline",
            "--no-extensions",
            "--no-context-files",
            "--no-skills",
            "--no-prompt-templates",
            "--no-themes",
            "--extension",
            str(Path(__file__).parent),
            "--provider",
            "smoke",
            "--model",
            "us.smoke-regional",
            "--tui-mode",
            "regular",
        ],
        cwd=directory,
        stdin=slave,
        stdout=slave,
        stderr=slave,
        start_new_session=True,
        env={
            "PATH": os.environ["PATH"],
            "HOME": directory,
            "PI_CODING_AGENT_DIR": str(agent),
            "TERM": "xterm-256color",
            "COLORTERM": "truecolor",
            "AWS_EC2_METADATA_DISABLED": "true",
        },
    )
    os.close(slave)
    try:
        startup = read_for(master, 5)
        assert process.poll() is None, startup
        assert "Failed to load" not in startup, startup
        os.write(master, b"/model\r")
        global_tab = read_for(master, 2)
        assert "Scope: global. | all" in global_tab, global_tab
        assert "global.smoke-alpha [smoke]" in global_tab, global_tab
        assert "us.smoke-regional [smoke]" not in global_tab, global_tab
        os.write(master, b"\t")
        all_tab = read_for(master, 1)
        assert "us.smoke-regional [smoke]" in all_tab, all_tab
        os.write(master, b"\t")
        global_again = read_for(master, 1)
        assert "global.smoke-alpha [smoke]" in global_again, global_again
        assert "us.smoke-regional [smoke]" not in global_again, global_again
        os.write(master, b"\x1b")
        read_for(master, 0.5)
        os.write(master, b"/reload\r")
        reloaded = read_for(master, 3)
        assert "Failed to load" not in reloaded, reloaded
        os.write(master, b"\x0c")
        shortcut = read_for(master, 2)
        assert "Scope: global. | all" in shortcut, shortcut
        assert "global.smoke-alpha [smoke]" in shortcut, shortcut
        assert "us.smoke-regional [smoke]" not in shortcut, shortcut
        os.write(master, b"\x1b")
        read_for(master, 0.5)
        os.write(master, b"\x04")
        shutdown = read_for(master, 2)
        assert process.wait(timeout=3) == 0, shutdown
        print(
            "PASS: installed Pi /model defaults to global.; Tab, Ctrl+L, /reload, and exit work."
        )
        print("Isolated temporary configuration; no model requests submitted.")
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=3)
        os.close(master)
