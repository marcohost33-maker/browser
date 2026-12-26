#!/usr/bin/env python3
"""Does Python read label.schema.json as tests/consent/label.test.js does?

Prints how many Unicode scalar values the schema accepts inside a label, and the
SHA-256 of their list. Both must equal the values in that test.
Usage: python3 -I spike/consent-surface/cross_engine.py
"""
import hashlib
import json
import pathlib
import re

schema = json.loads((pathlib.Path(__file__).parent / "label.schema.json").read_text(encoding="utf-8"))
refused = [re.compile(part["not"]["pattern"]) for part in schema["allOf"]]
digest, count = hashlib.sha256(), 0
for point in range(0x110000):
    if 0xD800 <= point <= 0xDFFF:
        continue
    if not any(pattern.search(f"a{chr(point)}b") for pattern in refused):
        count += 1
        digest.update(f"{point:x}\n".encode())
print(count, digest.hexdigest())
