"""Project commands for Windows, macOS and Linux. No pip packages required."""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]


def run(args: list[str]) -> None:
    print("\n> " + " ".join(args), flush=True)
    completed = subprocess.run(args, cwd=ROOT, check=False)
    if completed.returncode:
        raise SystemExit(completed.returncode)


def npm(*args: str) -> None:
    executable = shutil.which("npm.cmd" if os.name == "nt" else "npm")
    if not executable:
        raise SystemExit("npm is missing. Install Node.js 22 or newer, then reopen the terminal.")
    command = [executable, *args]
    if os.name == "nt":
        command = [os.environ.get("COMSPEC", "cmd.exe"), "/d", "/c", *command]
    run(command)


def tests() -> None:
    run([sys.executable, "-m", "unittest", "discover", "-s", "tests", "-p", "test_*.py", "-v"])
    files = sorted(str(p.relative_to(ROOT)) for p in (ROOT / "tests").glob("test_*.cjs"))
    if files:
        run(["node", "--test", *files])
    npm("test", "--prefix", "apps/web")
    if (ROOT / "database/package.json").is_file():
        npm("test", "--prefix", "database")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["setup", "test", "check", "ingest", "dev", "build", "start"])
    args = parser.parse_args()
    if sys.version_info < (3, 10):
        raise SystemExit("Python 3.10 or newer is required.")
    if not shutil.which("node"):
        raise SystemExit("Node.js 22 or newer is required. Reopen the terminal after installation.")
    if args.command == "setup":
        npm("ci", "--prefix", "scripts/validation")
        npm("ci", "--prefix", "scripts/processing")
        npm("ci", "--prefix", "apps/web")
        if (ROOT / "database/package.json").is_file():
            npm("ci", "--prefix", "database")
        print("\nSetup complete. Run python scripts/project.py ingest, then python scripts/project.py dev.")
        print("Processing tools are installed; optimization runs only when explicitly requested.")
    elif args.command in ("test", "check"):
        tests()
        if args.command == "check":
            npm("run", "typecheck", "--prefix", "apps/web")
            npm("run", "build", "--prefix", "apps/web")
    elif args.command == "ingest":
        run([sys.executable, "scripts/ingestion/ingest.py"])
    else:
        npm("run", args.command, "--prefix", "apps/web")


if __name__ == "__main__":
    main()
