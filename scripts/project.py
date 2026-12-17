"""Project commands for Windows, macOS and Linux. No pip packages required."""
from __future__ import annotations

import argparse
import json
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


def launch() -> None:
    library = Path(os.environ.get("AIRS_LIBRARY_ROOT", ROOT)).resolve()
    config_path = library / "airs.config.json"
    try:
        config = json.loads(config_path.read_text(encoding="utf-8-sig"))
        if not isinstance(config, dict) or config.get("schema_version") != 1:
            raise ValueError("Expected configuration schema version 1")
        for name in ("catalog", "generated_catalog", "curriculum_mappings"):
            if not isinstance(config.get(name), str) or not config[name].strip():
                raise ValueError(f"Missing {name} setting")
        mappings = json.loads((library / config["curriculum_mappings"]).read_text(encoding="utf-8-sig"))
        if not isinstance(mappings, dict) or not isinstance(mappings.get("segments"), list):
            raise ValueError("Curriculum mappings require a segments array")
    except (OSError, ValueError) as error:
        raise SystemExit(f"Startup configuration failed. Check airs.config.json and the curriculum mappings: {error}")
    run([sys.executable, "scripts/ingestion/ingest.py", "--root", str(library), "--allow-asset-holds"])
    try:
        catalog = json.loads((library / config["generated_catalog"]).read_text(encoding="utf-8-sig"))
        if not isinstance(catalog, dict) or not isinstance(catalog.get("assets"), list) or any(
            not isinstance(asset, dict) or not isinstance(asset.get("asset_id"), str)
            or not isinstance(asset.get("versions"), list) for asset in catalog["assets"]
        ):
            raise ValueError("Expected an assets array with registered asset IDs and version arrays")
    except (OSError, ValueError) as error:
        raise SystemExit(f"Startup catalog failed. Check the generated catalog and ingestion report: {error}")
    print("\nOpen the Local URL printed by Next.js after it starts. Press Ctrl+C to stop.", flush=True)
    npm("run", "dev", "--prefix", "apps/web")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["setup", "test", "check", "ingest", "launch", "dev", "build", "start"])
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
    elif args.command == "launch":
        launch()
    else:
        npm("run", args.command, "--prefix", "apps/web")


if __name__ == "__main__":
    main()
