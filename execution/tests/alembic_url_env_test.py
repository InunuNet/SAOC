"""Alembic rule and skill must honour $ALEMBIC_URL; a bare localhost:7077 is dead on a VM (Athanor Linux)."""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
FILES = [".agent/rules/_core/alembic.md", ".agent/skills/alembic.md"]
DEFAULTED = "${ALEMBIC_URL:-http://localhost:7077}"
fail = 0

for rel in FILES:
    path = ROOT / rel
    if not path.is_file():
        continue  # a template subset may omit a file
    for n, line in enumerate(path.read_text().splitlines(), 1):
        rest = line.replace(DEFAULTED, "")
        if "localhost:7077" in rest and "ALEMBIC_URL" not in rest:
            print(f"FAIL {rel}:{n}: bare localhost:7077 ignores $ALEMBIC_URL: {line.strip()[:90]}")
            fail += 1

if fail:
    sys.exit(1)
print("PASS: alembic rule and skill honour $ALEMBIC_URL")
