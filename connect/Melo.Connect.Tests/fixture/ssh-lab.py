"""Loopback-only SSH fixture. A session can start only the local test MCP server."""
import base64
import hashlib
import json
import logging
from pathlib import Path
import socket
import subprocess
import sys
import threading
import time

import paramiko


def run(directory):
    directory.mkdir(parents=True, exist_ok=True)
    logging.getLogger("paramiko").setLevel(logging.CRITICAL)
    host_key = paramiko.RSAKey.generate(2048)
    authorized = directory / "authorized-key.pub"
    mcp = Path(__file__).with_name("mcp.mjs")

    class Session(paramiko.ServerInterface):
        def __init__(self):
            self.shell = threading.Event()

        def get_allowed_auths(self, username):
            return "publickey"

        def check_auth_publickey(self, username, candidate):
            try:
                algorithm, public_key, *_ = authorized.read_text().split()
                if (username == "melo-studio" and candidate.get_name() == algorithm
                        and candidate.get_base64() == public_key):
                    return paramiko.AUTH_SUCCESSFUL
            except (OSError, ValueError):
                pass
            return paramiko.AUTH_FAILED

        def check_channel_request(self, kind, channel_id):
            return paramiko.OPEN_SUCCEEDED if kind == "session" else paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

        def check_channel_shell_request(self, channel):
            self.shell.set()
            return True

    def handle(peer):
        transport = paramiko.Transport(peer)
        worker = None
        try:
            session = Session()
            transport.add_server_key(host_key)
            transport.start_server(server=session)
            channel = transport.accept(10)
            if channel is None or not session.shell.wait(10):
                return
            worker = subprocess.Popen(["node", str(mcp)], stdin=subprocess.PIPE,
                                      stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)

            def send_input():
                try:
                    while data := channel.recv(8192):
                        worker.stdin.write(data)
                        worker.stdin.flush()
                    worker.stdin.close()
                except (EOFError, OSError):
                    pass

            threading.Thread(target=send_input, daemon=True).start()
            while line := worker.stdout.readline():
                channel.sendall(line)
            channel.send_exit_status(worker.wait())
        except (EOFError, OSError, paramiko.SSHException):
            pass
        finally:
            if worker is not None and worker.poll() is None:
                worker.terminate()
            transport.close()

    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen(12)
        listener.settimeout(1)
        fingerprint = base64.b64encode(hashlib.sha256(host_key.asbytes()).digest()).decode().rstrip("=")
        profile = {"name": "Studio Lab", "server": "127.0.0.1", "port": listener.getsockname()[1],
                   "user": "melo-studio", "fingerprint": "SHA256:" + fingerprint, "project": "alpha"}
        (directory / "profile.json").write_text(json.dumps(profile), encoding="utf-8")
        (directory / "test.json").write_text(
            json.dumps({"profile": profile, "authorizedPublicKey": str(authorized)}), encoding="utf-8")
        print("Loopback SSH / MCP fixture ready", flush=True)
        deadline = time.monotonic() + 900
        while time.monotonic() < deadline and not (directory / "stop").exists():
            try:
                peer, _ = listener.accept()
                threading.Thread(target=handle, args=(peer,), daemon=True).start()
            except TimeoutError:
                pass


if __name__ == "__main__":
    run(Path(sys.argv[1]).resolve())
