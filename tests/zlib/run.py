"""Compare all standalone codec scripts using the file-test process runner."""
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent/'fs'))
from run import main

if __name__ == '__main__':
    raise SystemExit(main(HERE))
