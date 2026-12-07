"""Every vendor-upload-token-gate spec file must be reachable in a CI or QA checkout (not git-ignored).

Reads the paths from goldens/gitignore-unignore.txt and asks git, pattern-only (--no-index), whether any
is ignored. git check-ignore exits 1 when none is ignored, 0 when some is, 128 on error; only 1 passes.
Run from the repository root:  python3 .agent/memory/project/specs/vendor-upload-token-gate/checks/check_unignored.py
"""
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
LINES = (HERE.parent / 'goldens' / 'gitignore-unignore.txt').read_text().splitlines()
paths = [line[1:] for line in LINES if line.startswith('!')]
if not paths:
    print('FAIL: goldens/gitignore-unignore.txt lists no paths')
    sys.exit(1)
ROOT = os.environ.get('VUTG_ROOT', os.getcwd())
result = subprocess.run(
    ['git', '-C', ROOT, 'check-ignore', '--no-index', *paths], capture_output=True, text=True, timeout=30
)
if result.returncode == 1:
    print(f'PASS: none of the {len(paths)} spec files is git-ignored')
    sys.exit(0)
if result.returncode == 0:
    print('FAIL: still git-ignored (add the lines from goldens/gitignore-unignore.txt to .gitignore):')
    print(result.stdout.rstrip())
    sys.exit(1)
print(f'FAIL: git check-ignore errored ({result.returncode}): {result.stderr.strip()}')
sys.exit(1)
