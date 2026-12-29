"""Compare real terminal I/O using only a disposable Linux pseudo-terminal."""
import argparse
import json
import os
from pathlib import Path
import select
import shutil
import signal
import subprocess
import tempfile
import termios

HERE = Path(__file__).resolve().parent


def run(binary, mode):
    with tempfile.TemporaryDirectory(prefix="stream-pty-") as path:
        script = "tty-signal.cjs" if mode.startswith("SIG") else "tty-io.cjs"
        shutil.copyfile(HERE / "fixtures" / script, Path(path, script))
        master, slave = os.openpty()
        try:
            termios.tcsetwinsize(slave, (31, 99))
            before = termios.tcgetattr(slave)
            env = {"LANG": "C.UTF-8", "PATH": "/nonexistent", "HOME": path,
                   "TMPDIR": path, "TZ": "UTC", "TERM": "xterm"}
            proc = subprocess.Popen([binary, script, mode], cwd=path, env=env,
                                    stdin=slave, stdout=subprocess.PIPE, stderr=slave)
            records = []
            wire = bytearray()
            try:
                pending = b""
                while True:
                    ready, _, _ = select.select([proc.stdout, master], [], [], 12)
                    if not ready:
                        raise TimeoutError((mode, records, bytes(wire)))
                    if master in ready:
                        wire += os.read(master, 8192)
                    if proc.stdout not in ready:
                        continue
                    chunk = os.read(proc.stdout.fileno(), 8192)
                    if not chunk:
                        break
                    pending += chunk
                    while b"\n" in pending:
                        line, pending = pending.split(b"\n", 1)
                        row = json.loads(line)
                        records.append(row)
                        if row[0] == "signal":
                            if termios.tcgetattr(slave)[3] & (termios.ECHO | termios.ICANON):
                                raise AssertionError("signal target is not in raw mode")
                            proc.send_signal(signal.Signals[row[1]])
                        elif row[0] == "ready":
                            if termios.tcgetattr(slave)[3] & (termios.ECHO | termios.ICANON):
                                raise AssertionError("raw terminal was not activated")
                            termios.tcsetwinsize(slave, (42, 105))
                            proc.send_signal(signal.SIGWINCH)
                        elif row[0] == "resized":
                            os.write(master, b"X\x00\xc3\xa9\r")
                status = proc.wait(timeout=5)
                while select.select([master], [], [], 0)[0]:
                    wire += os.read(master, 8192)
                return (records, pending.hex(), status, wire.hex(),
                        termios.tcgetattr(slave) == before)
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()
                proc.stdout.close()
        finally:
            os.close(slave)
            os.close(master)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", type=Path, required=True)
    parser.add_argument("--runtime", type=Path, required=True)
    args = parser.parse_args()
    for mode in ["transfer", "exit", "SIGINT", "SIGTERM", "SIGINT-listener", "SIGTERM-listener"]:
        reference = run(args.node.resolve(), mode)
        candidate = run(args.runtime.resolve(), mode)
        expected = ["initial", "extra", "ready", "resized", "received", "normal"]
        if mode == "exit":
            expected = ["initial", "raw"]
        status = 7 if mode == "exit" else 0
        if mode.startswith("SIG"):
            name, _, listener = mode.partition("-")
            expected = ["signal", "handled"] if listener else ["signal"]
            status = 22 if listener else -signal.Signals[name]
        if ([v[0] for v in reference[0]] != expected or reference[1] or
                reference[2] != status or not reference[-1]):
            raise AssertionError(("reference", mode, reference))
        if candidate != reference:
            raise AssertionError((mode, reference, candidate))
        print("PASS", mode, json.dumps(reference, ensure_ascii=True))


if __name__ == "__main__":
    main()
