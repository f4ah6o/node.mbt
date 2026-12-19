"""Run full Node.js zlib tests, including the original test/common helper."""
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent/'fs'))
from upstream import main

if __name__ == '__main__':
    # The convenience-method matrix exercises several formats and compares
    # large typed arrays. Keep the timeout equal for both CLIs.
    raise SystemExit(main(HERE, timeout=60))
