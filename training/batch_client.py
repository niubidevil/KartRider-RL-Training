"""Binary transport for multiple environments hosted in one KartSim worker."""

import json
import os
import struct
import subprocess

MAGIC = b"PPKD"
VERSION = 1
LIMIT = 16 * 1024 * 1024
HEADER = struct.Struct("<4sHHII")
REQUEST = struct.Struct("<HBBBbdI")
RESPONSE = struct.Struct("<HHI")
OPERATIONS = {"reset": 0, "drive": 1, "step": 2, "analysis": 3}


def read_event(pipe, size):
    chunks = bytearray()
    while len(chunks) < size:
        block = pipe.read(size - len(chunks))
        if not block:
            raise RuntimeError("The batch simulator disconnected while receiving a frame.")
        chunks.extend(block)
    return bytes(chunks)


class BatchClient:
    def __init__(self, root, client, revision, track, kart, settings, count):
        self.count = count
        self.serial = 0
        self.worker = subprocess.Popen([
            "node", "--no-warnings", "--import", (client / "src/physics/node-raw-test-hook.mjs").as_uri(),
            "--import", (client / "node_modules/tsx/dist/loader.mjs").as_uri(),
            str(root / "web-sim/batch-worker.mjs"), track, str(kart), json.dumps(settings), str(count),
        ], cwd=root, env={**os.environ, "PPKDC_GAME_REVISION": revision}, stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, creationflags=(subprocess.CREATE_NO_WINDOW | subprocess.BELOW_NORMAL_PRIORITY_CLASS)
            if os.name == "nt" else 0)

    def request(self, messages):
        if not 1 <= len(messages) <= self.count:
            raise ValueError("Invalid batch row count.")
        blocks = [struct.pack("<H", len(messages))]
        for identifier, message in messages:
            operation = OPERATIONS[message["operation"]]
            flags = int(bool(message.get("capture"))) | (int(bool(message.get("full"))) << 1)
            action = message.get("pressed", message.get("offset", 0))
            extra = {key: message[key] for key in ("scenario", "practice") if key in message}
            metadata = json.dumps(extra).encode() if extra else b""
            blocks.extend((REQUEST.pack(identifier, operation, flags, message.get("ticks", 0), action,
                                        message["cruise"], len(metadata)), metadata))
        body = b"".join(blocks)
        self.serial = (self.serial + 1) % 2**32
        try:
            self.worker.stdin.write(HEADER.pack(MAGIC, VERSION, 1, self.serial, len(body)) + body)
            self.worker.stdin.flush()
        except OSError as error:
            raise RuntimeError("The batch simulator closed its input pipe.") from error
        magic, version, kind, response_id, length = HEADER.unpack(read_event(self.worker.stdout, HEADER.size))
        if (magic, version, response_id) != (MAGIC, VERSION, self.serial) or kind not in (2, 3) or length > LIMIT:
            raise RuntimeError("The batch simulator sent a mismatched frame.")
        response = read_event(self.worker.stdout, length)
        if kind == 3:
            raise RuntimeError(response.decode())
        count, = struct.unpack_from("<H", response)
        if count != len(messages):
            raise RuntimeError("The batch simulator returned a mismatched environment count.")
        results = []
        offset = 2
        for identifier, _message in messages:
            actual, dimensions, length = RESPONSE.unpack_from(response, offset)
            offset += RESPONSE.size
            if actual != identifier or dimensions > 128 or offset + dimensions * 4 + length > len(response):
                raise RuntimeError("The batch simulator returned a mismatched environment.")
            observation = struct.unpack_from(f"<{dimensions}f", response, offset)
            offset += dimensions * 4
            result = json.loads(response[offset:offset + length])
            offset += length
            results.append({**result, "observation": observation})
        if offset != len(response):
            raise RuntimeError("The batch response contains extra data.")
        return results

    def close(self):
        if self.worker.stdin:
            try:
                self.worker.stdin.close()
            except OSError:
                pass
        try:
            self.worker.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.worker.terminate()
            self.worker.wait(timeout=5)
        self.worker.stdout.close()
