#!/usr/bin/env python3
"""Run interactively on the VPS, in the new release directory."""
import getpass
import hashlib
import os
import re
import secrets
import tempfile
from pathlib import Path

path = Path(".env.local")
if not path.is_file() or path.is_symlink():
    raise SystemExit("Run in a release directory containing a regular .env.local.")
original = path.read_text()
if re.search(r"^[ \t]*JRAIOT_ENGINEER_HASH[ \t]*=[ \t]*\S", original, re.M):
    if input("Engineering credential exists. Rotate it? [y/N] ").strip().lower() != "y":
        raise SystemExit("No change.")
engineer = input("Engineering ID [jrcore-engineer]: ").strip() or "jrcore-engineer"
if not re.fullmatch(r"[A-Za-z0-9._-]{3,64}", engineer):
    raise SystemExit("Invalid ID.")
password = getpass.getpass("Engineering password (unique, 16–128 chars): ")
again = getpass.getpass("Confirm engineering password: ")
if not 16 <= len(password) <= 128 or password != again:
    raise SystemExit("Password invalid or confirmation differs.")
salt = secrets.token_bytes(16)
hashed = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=16384, r=8, p=1, dklen=64)
values = {"JRAIOT_ENGINEER_ID": engineer, "JRAIOT_ENGINEER_SALT": salt.hex(), "JRAIOT_ENGINEER_HASH": hashed.hex()}
lines = [line for line in original.splitlines() if not re.match(r"^\s*(?:export\s+)?JRAIOT_ENGINEER_(?:ID|SALT|HASH)\s*=", line)]
fd, tmp = tempfile.mkstemp(prefix=".engineering-env-", dir=".")
try:
    with os.fdopen(fd, "w") as out:
        out.write("\n".join(lines) + "\n\n" + "\n".join(k+"="+v for k,v in values.items()) + "\n")
        out.flush()
        os.fsync(out.fileno())
    os.replace(tmp, path)
finally:
    if os.path.exists(tmp):
        os.unlink(tmp)
print("Engineering credential hash saved. Activate/restart only the intended application service.")
