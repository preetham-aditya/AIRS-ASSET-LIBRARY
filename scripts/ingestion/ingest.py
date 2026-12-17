"""Run the local AIRS intake pipeline. No cloud services or paid API calls.

Checks are automatic. Repair and optimization are explicit candidate-creation
options; neither replaces originals nor chooses a version for publication.
"""
import argparse
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys
from uuid import uuid4

SOURCE_ROOT = Path(__file__).resolve().parents[2]


def module(name, relative):
    spec = importlib.util.spec_from_file_location(name, SOURCE_ROOT / relative)
    loaded = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(loaded)
    return loaded


audit_tool = module("airs_audit", "scripts/audit_glb_v2.py")
metadata_tool = module("airs_metadata", "scripts/ingestion/generate_metadata.py")
normal_tool = module("airs_normal_repair", "scripts/processing/repair_glb_normals.py")


def read_optional(path):
    return audit_tool.read_object(path) if path.is_file() else None


def settings(root, config_path="airs.config.json", catalog=None, qa=None):
    root = root.resolve()
    config_file = audit_tool.project_path(root, config_path)
    config = read_optional(config_file) or {}
    result = {"catalog": catalog or config.get("catalog", "metadata/catalog.json"),
              "qa": qa or config.get("browser_qa_report", "reports/browser-qa-report.json"),
              "generated_catalog": config.get("generated_catalog", "metadata/catalog.generated.json"),
              "size_target": round(float(config.get("processing", {}).get("size_warning_mb", 5)) * 1_000_000),
              "triangle_target": int(config.get("processing", {}).get("triangle_warning", 100_000))}
    paths = {key: audit_tool.project_path(root, result[key]) for key in ("catalog", "qa", "generated_catalog")}
    if paths["catalog"] == paths["generated_catalog"]:
        raise ValueError("Generated metadata cannot replace the curated source catalog")
    protected = {"browser QA input": paths["qa"], "configuration": config_file,
                 "curriculum mappings": audit_tool.project_path(root, config.get("curriculum_mappings", "metadata/curriculum-mappings.json"))}
    for label, protected_path in protected.items():
        if paths["generated_catalog"] == protected_path:
            raise ValueError(f"Generated metadata cannot replace {label}")
    # Resolve and validate every configurable destination before run() writes
    # the first audit report. A root-contained path alone is not sufficient:
    # it could otherwise name an original GLB or an application source file.
    for key, folder, label in (("generated_catalog", "metadata", "Generated catalog"),
                               ("qa", "reports", "Browser QA input")):
        file = paths[key]
        if file.suffix.lower() != ".json" or not file.is_relative_to(root / folder):
            raise ValueError(f"{label} must be a JSON file under {folder}/")
    if paths["qa"] in (paths["catalog"], config_file, protected["curriculum mappings"]):
        raise ValueError("Browser QA input must not share a curated or configuration path")
    if result["size_target"] <= 0 or result["triangle_target"] <= 0:
        raise ValueError("Processing thresholds must be positive")
    return result


def archive(root, relative):
    path = audit_tool.project_path(root, relative)
    if not path.exists():
        return
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    destination = path.parent / "history" / f"{path.stem}-{stamp}-{uuid4().hex[:8]}.json"
    destination.parent.mkdir(parents=True, exist_ok=True)
    with destination.open("xb") as output:
        output.write(path.read_bytes())


def validate(root, mode, force=False):
    node = shutil.which("node")
    if not node:
        raise RuntimeError("Node.js is required. Install dependencies with the project setup command first.")
    folder = "gltf-validation" if mode == "raw" else "gltf-validation-processed"
    summary_path = root / "reports" / folder / "summary.json"
    previous = read_optional(summary_path)
    command = [node, str(SOURCE_ROOT / "scripts/validation/validate_glb_v3.cjs"), mode, "--root", str(root)]
    if force:
        command.append("--force")
    completed = subprocess.run(command, cwd=root, check=False)
    summary = read_optional(summary_path)
    if completed.returncode not in (0, 1) or not summary or not summary.get("run_id") or (
            previous and summary["run_id"] == previous.get("run_id")):
        raise RuntimeError(f"{mode} validation did not finish. Previous reports were not treated as a new result.")
    if summary.get("execution_errors"):
        raise RuntimeError(f"{mode} validation had {summary['execution_errors']} execution errors; see its summary.")
    return summary


def repair_candidates(root, raw_summary):
    """Only zero-normal failures are eligible. Unknown failures require review."""
    outcomes = []
    for row in raw_summary["assets"]:
        if row.get("status") != "failed":
            continue
        error_codes = {i["code"] for i in row.get("issue_counts", []) if i.get("severity") == 0}
        result = {"asset_id": row["asset_id"], "source": row["file"], "source_sha256": row["sha256"]}
        if error_codes != {"ACCESSOR_VECTOR3_NON_UNIT"}:
            outcomes.append({**result, "status": "manual_review", "reason": "unsupported_validation_errors"})
            continue
        # An existing documented repair is still a candidate. Verify both
        # hashes before skipping work; the next stage validates it again.
        found = None
        for report_path in sorted((root / "reports/normal-repair").rglob("*.json")):
            try:
                prior = audit_tool.read_object(report_path)
            except (OSError, ValueError):
                continue
            if prior.get("source_sha256") != row["sha256"] or not prior.get("output_sha256"):
                continue
            for candidate in (root / "assets/processed" / row["asset_id"]).glob("*.glb"):
                if candidate.is_file() and not candidate.is_symlink() and audit_tool.sha256(candidate) == prior["output_sha256"]:
                    found = candidate
                    break
            if found:
                outcomes.append({**result, "status": "existing_candidate", "output": found.relative_to(root).as_posix(),
                                 "output_sha256": prior["output_sha256"], "source_report": report_path.relative_to(root).as_posix(),
                                 "note": "Existing documented candidate reused; technical and visual approval remain independent."})
                break
        if found:
            continue
        source = audit_tool.project_path(root, row["file"])
        raw = source.read_bytes()
        if hashlib.sha256(raw).hexdigest() != row["sha256"]:
            raise RuntimeError(f"File changed during ingestion: {row['file']}; run again")
        try:
            output, details = normal_tool.repair(raw)
        except (OSError, ValueError, KeyError, IndexError, TypeError) as error:
            outcomes.append({**result, "status": "manual_review", "reason": str(error)})
            continue
        output_hash = hashlib.sha256(output).hexdigest()
        # Reuse an exact existing repair; do not add copies for the pilot batch.
        existing = next((p for p in (root / "assets/processed" / row["asset_id"]).glob("*.glb")
                         if p.is_file() and not p.is_symlink() and audit_tool.sha256(p) == output_hash), None)
        if existing:
            outcomes.append({**result, "status": "existing_candidate", "output": existing.relative_to(root).as_posix(),
                             "output_sha256": output_hash})
            continue
        destination = audit_tool.project_path(root,
            f"assets/processed/{row['asset_id']}/{source.stem}.normals-{row['sha256'][:12]}.repaired.glb")
        report_path = root / "reports/normal-repair" / row["asset_id"] / f"{row['sha256']}.json"
        if destination.exists() or report_path.exists():
            outcomes.append({**result, "status": "manual_review", "reason": "candidate_or_report_already_exists_with_different_content"})
            continue
        destination.parent.mkdir(parents=True, exist_ok=True)
        report_path.parent.mkdir(parents=True, exist_ok=True)
        with destination.open("xb") as file:
            file.write(output)
        repair_report = {**result, "output": destination.relative_to(root).as_posix(), "output_sha256": output_hash,
                         "affected_primitives": len(details), "repaired_zero_normals": sum(d["repaired"] for d in details),
                         "fallback_count": 0, "details": details,
                         "status": "pending_gltf_validation_and_visual_review"}
        audit_tool.write_atomic(report_path, repair_report)
        outcomes.append({k: v for k, v in repair_report.items() if k != "details"})
    return outcomes


def reconcile_intake(intake, validation, catalog):
    """A repeated audit must not clear review flags without fresh bound evidence."""
    rows = {r["file"]: r for r in validation["assets"]}
    versions = {v["path"]: v for a in catalog["assets"] for v in a["versions"]}
    for row in intake["assets"]:
        current = rows.get(row.get("file"))
        version = versions.get(row.get("file"))
        technical_current = bool(current and current.get("sha256") == row.get("sha256")
                                 and version and version["technical_validation"].get("evidence_verified"))
        row["technical_revalidation_required"] = not technical_current
        row["visual_revalidation_required"] = not version or version["review_requirements"]["visual"]
        row["revalidation_required"] = row["technical_revalidation_required"] or row["visual_revalidation_required"]


def run(root, *, config_path="airs.config.json", catalog=None, qa=None, force=False, repair=False, optimize=None):
    root = root.resolve()
    config = settings(root, config_path, catalog, qa)
    intake_file = root / "reports/intake-report.json"
    prior = read_optional(intake_file)
    intake = audit_tool.audit(root, config["catalog"], prior, config["size_target"], config["triangle_target"])
    if prior is not None:
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        audit_tool.write_atomic(root / "reports/intake-history" / f"intake-{stamp}.json", prior)
    audit_tool.write_atomic(intake_file, intake)
    raw = validate(root, "raw", force)
    repairs = repair_candidates(root, raw) if repair else []
    processed = validate(root, "processed", force)
    generated = metadata_tool.generate(root, config["catalog"], config["qa"])
    optimizations = []
    for asset_id in dict.fromkeys(optimize or []):
        asset = next((a for a in generated["assets"] if a["asset_id"] == asset_id), None)
        if not asset or not asset["delivery_candidate"].get("path"):
            raise ValueError(f"No selected candidate for asset {asset_id}; curate a version before optimizing")
        candidate = next(v for v in asset["versions"] if v["path"] == asset["delivery_candidate"]["path"])
        if candidate["review_requirements"]["technical"] or metadata_tool.blocked(candidate):
            raise ValueError(f"Selected candidate for {asset_id} has not passed current technical checks")
        node = shutil.which("node")
        command = [node, str(SOURCE_ROOT / "scripts/processing/optimize_candidate.mjs"), "--root", str(root),
                   "--input", candidate["path"], "--min-bytes", str(config["size_target"])]
        completed = subprocess.run(command, cwd=root, check=False)
        if completed.returncode:
            raise RuntimeError(f"Optimization did not complete for {asset_id}; original and selection are preserved")
        optimizations.append({"asset_id": asset_id, "source": candidate["path"], "result": "see_optimization_report"})
    if optimizations:
        processed = validate(root, "processed")
        generated = metadata_tool.generate(root, config["catalog"], config["qa"])
    reconcile_intake(intake, raw, generated)
    audit_tool.write_atomic(intake_file, intake)
    audit_tool.write_atomic(audit_tool.project_path(root, config["generated_catalog"]), generated)
    problems = list(intake["discovery_issues"])
    problems.extend(f"{r['asset_id']}: {r['status']}" for r in intake["assets"]
                    if r["status"] in ("failed", "missing_file", "multiple_files"))
    for asset in generated["assets"]:
        selected = next((v for v in asset["versions"] if v["path"] == asset["delivery_candidate"].get("path")), None)
        if not selected or selected["technical_validation"]["status"] in ("failed", "validation_failed", "pending"):
            problems.append(f"{asset['asset_id']}: select a technically validated candidate")
    result = {"schema_version": 1, "run_id": str(uuid4()), "generated_at": datetime.now(timezone.utc).isoformat(),
              "status": "incomplete" if problems else "complete_with_review",
              "scope": "Local intake only. Failed original versions are retained; usable candidates and human approvals are separate.",
              "assets": len(generated["assets"]), "versions": sum(len(a["versions"]) for a in generated["assets"]),
              "published": 0, "catalog": config["generated_catalog"],
              "validation": {name: {k: summary[k] for k in ("total", "passed", "review", "failed", "validated", "cached")}
                             for name, summary in (("raw", raw), ("processed", processed))},
              "repair_requested": repair, "repairs": repairs, "optimizations": optimizations,
              "review_queue": [{"asset_id": a["asset_id"], "title": a["title"],
                                "candidate": a["delivery_candidate"], "blockers": a["eligibility"]["blockers"]}
                               for a in generated["assets"]], "problems": problems}
    archive(root, "reports/ingestion-summary.json")
    audit_tool.write_atomic(root / "reports/ingestion-summary.json", result)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=SOURCE_ROOT)
    parser.add_argument("--config", default="airs.config.json")
    parser.add_argument("--catalog")
    parser.add_argument("--qa")
    parser.add_argument("--force-validation", action="store_true")
    parser.add_argument("--allow-asset-holds", action="store_true",
                        help="Succeed when the generated catalog is usable and individual assets still need review")
    parser.add_argument("--repair", action="store_true", help="Create supported normal-repair candidates")
    parser.add_argument("--optimize", action="append", metavar="ASSET_ID", help="Request a conservative compression candidate for one selected asset")
    args = parser.parse_args()
    try:
        result = run(args.root, config_path=args.config, catalog=args.catalog, qa=args.qa,
                     force=args.force_validation, repair=args.repair, optimize=args.optimize)
        print(f"\nIntake: {result['status']} | Assets: {result['assets']} | Versions: {result['versions']} | Published: 0")
        for row in result["review_queue"]:
            print(f"{row['asset_id']} | {row['title']} | remaining: {', '.join(row['blockers']) or 'explicit publication authorization'}")
        for problem in result["problems"]:
            print(f"ACTION: {problem}")
        print("Report: reports/ingestion-summary.json")
        return 1 if result["problems"] and not args.allow_asset_holds else 0
    except (OSError, ValueError, RuntimeError, TypeError, KeyError) as error:
        print(f"Ingestion stopped: {error}", file=sys.stderr)
        print("Existing models and curated choices were preserved. Correct the problem and run again.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
