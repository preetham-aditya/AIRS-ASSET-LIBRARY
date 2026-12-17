"""AIRS local metadata generator. Python 3.10+, standard library only.

Run from anywhere: python scripts/ingestion/generate_metadata.py
Optional: --catalog metadata/batch-001.catalog.draft.json
Reads source GLBs and reports; writes a separate draft, never publishes assets.
"""
import argparse
from collections import defaultdict
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path, PurePosixPath
import struct
import sys
import tempfile
import os


MANAGED = {"raw_file", "delivery_candidate", "other_versions", "versions",
           "publishable", "status", "technical_metadata", "metadata_issues", "eligibility"}
REPORTS = {
    "intake": ("reports/intake-report.json", "assets", "file", "asset_id"),
    "raw_validation": ("reports/gltf-validation/summary.json", "assets", "file", "asset_id"),
    "processed_validation": ("reports/gltf-validation-processed/summary.json", "assets", "file", "asset_id"),
    "browser": ("reports/browser-qa-report.json", "records", "path", "id"),
}


def load_json(path):
    obj = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(obj, dict):
        raise ValueError(f"Expected a JSON object: {path}")
    return obj


def local_path(root, value):
    p = (root / value).resolve()
    if not p.is_relative_to(root):
        raise ValueError(f"Path outside project: {value}")
    return p


def normalized(value):
    if not isinstance(value, str) or not value:
        return None
    p = PurePosixPath(value.replace("\\", "/"))
    if not p.parts or p.is_absolute() or ".." in p.parts or ":" in p.parts[0]:
        return None
    return p.as_posix()


def hash_file(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def inspect(path):
    """Read real GLB header and JSON metadata, not decoded geometry."""
    size = path.stat().st_size
    result = {"bytes": size, "sha256": hash_file(path), "inspection_errors": []}
    try:
        with path.open("rb") as f:
            magic, version, length = struct.unpack("<4sII", f.read(12))
            if magic != b"glTF" or version != 2 or length != size:
                raise ValueError("Invalid GLB 2 header or length")
            n, kind = struct.unpack("<II", f.read(8))
            if kind != 0x4E4F534A or n % 4 or n > min(size - 20, 64 * 1024 * 1024):
                raise ValueError("Invalid or oversized GLB JSON chunk")
            model = json.loads(f.read(n).decode("utf-8"))
        if model.get("asset", {}).get("version") != "2.0":
            raise ValueError("Invalid glTF asset version")
        meshes = model.get("meshes", [])
        nodes = model.get("nodes", [])
        accessors = model.get("accessors", [])
        triangles = 0
        for mesh in meshes:
            for primitive in mesh.get("primitives", []):
                idx = primitive.get("indices", primitive.get("attributes", {}).get("POSITION"))
                if not isinstance(idx, int) or not 0 <= idx < len(accessors):
                    raise ValueError("Primitive lacks a valid index/POSITION accessor")
                count = accessors[idx]["count"]
                if not isinstance(count, int) or count < 0:
                    raise ValueError("Invalid accessor count")
                mode = primitive.get("mode", 4)
                if mode == 4:
                    triangles += count // 3
                elif mode in (5, 6):
                    triangles += max(count - 2, 0)
        external = [x["uri"] for k in ("buffers", "images") for x in model.get(k, [])
                    if isinstance(x.get("uri"), str) and not x["uri"].startswith("data:")]
        result.update(glb_version=version, mesh_count=len(meshes), node_count=len(nodes),
                      estimated_triangles=triangles,
                      named_mesh_nodes=sorted({x["name"] for x in nodes
                                               if "mesh" in x and isinstance(x.get("name"), str)}),
                      material_count=len(model.get("materials", [])),
                      texture_count=len(model.get("textures", [])),
                      animation_count=len(model.get("animations", [])),
                      required_extensions=model.get("extensionsRequired", []),
                      external_resource_uris=external)
        if not meshes:
            result["inspection_errors"].append("No meshes found")
    except (ValueError, TypeError, KeyError, AttributeError, IndexError, struct.error) as e:
        result["inspection_errors"].append(str(e))
    return result


def read_reports(root, qa_path, issues):
    indexes = {}
    for name, (rel, rows_key, path_key, id_key) in REPORTS.items():
        rel = qa_path if name == "browser" else rel
        file = local_path(root, rel)
        index = {}
        indexes[name] = index
        if not file.is_file():
            issues.append(f"Missing report: {rel}; corresponding checks remain pending")
            continue
        doc = load_json(file)
        rows = doc.get(rows_key)
        if not isinstance(rows, list):
            raise ValueError(f"Missing {rows_key} array in {rel}")
        for row in rows:
            path = normalized(row.get(path_key))
            if not path:
                continue  # e.g. missing-file entries in the intake audit
            if path in index:
                raise ValueError(f"Duplicate report entry for {path} in {rel}")
            index[path] = (row, row.get(id_key), rel,
                           row.get("recordedAt") or doc.get("generated_at") or doc.get("generatedAt"))
    return indexes


def evidence(entry, aid, live, path, audit_changed=False):
    """Legacy reports have no checksum except intake; do not imply hash binding."""
    if entry is None:
        return None, "missing"
    row, row_id, source, timestamp = entry
    if row_id != aid:
        return None, "asset_id_mismatch"
    digest = row.get("sha256")
    size = row.get("fileBytes", row.get("bytes"))
    if digest and digest != live["sha256"]:
        return None, "hash_mismatch"
    if size is not None and size != live["bytes"]:
        return None, "size_mismatch"
    if audit_changed and not digest:
        return None, "raw_file_changed_since_intake"
    if not digest and timestamp:
        try:
            t = datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
            if t.tzinfo is not None and path.stat().st_mtime > t.timestamp() + 2:
                return None, "file_newer_than_report"
        except (ValueError, TypeError, AttributeError):
            pass
    identity = "sha256" if digest else ("path_and_size" if size is not None else "path_only")
    return {"report_path": source, "recorded_at": timestamp, "identity_check": identity}, "matched"


def verified_validation(root, row):
    """Check immutable evidence and its binding, not editable summary flags alone."""
    if not row.get("sha256") or not row.get("report_sha256") or not row.get("report"):
        return None, "legacy_report_unbound"
    try:
        report_path = normalized(row["report"])
        folder = "gltf-validation" if str(row.get("file", "")).startswith("assets/raw/") else "gltf-validation-processed"
        if not report_path or not report_path.startswith(f"reports/{folder}/evidence/"):
            return None, "invalid_evidence_path"
        raw = local_path(root, report_path).read_bytes()
        if hashlib.sha256(raw).hexdigest() != row["report_sha256"]:
            return None, "evidence_hash_mismatch"
        doc = json.loads(raw.decode("utf-8-sig"))
        binding = doc.get("_airs", {})
        keys = ("asset_id", "file", "sha256", "bytes", "validator_version", "validation_policy")
        if not all(binding.get(k) == row.get(k) and row.get(k) is not None for k in keys):
            return None, "evidence_binding_mismatch"
        issues = doc["issues"]
        counts = [issues[k] for k in ("numErrors", "numWarnings", "numInfos", "numHints")]
        if not all(type(n) is int and n >= 0 for n in counts):
            return None, "invalid_evidence_counts"
        grouped = defaultdict(int)
        for issue in issues["messages"]:
            grouped[(issue["severity"], issue["code"])] += 1
        errors, warnings, infos, hints = counts
        truncated = bool(issues.get("truncated"))
        return {"errors": errors, "warnings": warnings, "infos": infos, "hints": hints,
                "truncated": truncated,
                "status": "failed" if errors else "review" if warnings or truncated else "passed",
                "issue_counts": [{"severity": sev, "code": code, "count": n}
                                 for (sev, code), n in grouped.items()]}, None
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return None, "unreadable_validation_evidence"


def review_identity_valid(review):
    name = review.get("reviewer")
    if not isinstance(name, str) or not name.strip():
        return False
    try:
        return datetime.fromisoformat(review.get("recorded_at", "").replace("Z", "+00:00")).tzinfo is not None
    except (ValueError, TypeError, AttributeError):
        return False


def baseline_evidence(root, aid, record, browser_row, matched):
    if record["variant"] == "raw":
        return {"status": "not_applicable"}
    if not matched or matched.get("identity_check") != "sha256":
        return {"status": "pending", "reason": "candidate_review_not_hash_bound"}
    baseline = browser_row.get("baseline")
    if not isinstance(baseline, dict):
        return {"status": "pending", "reason": "comparison_missing"}
    rel = normalized(baseline.get("path"))
    if not rel or rel == record["path"]:
        return {"status": "pending", "reason": "invalid_baseline_path"}
    parts = PurePosixPath(rel).parts
    if len(parts) < 4 or parts[:1] != ("assets",) or parts[2] != aid or not (
            parts[1] == "raw" or parts[1] == "processed" and Path(rel).stem.lower().endswith(".repaired")):
        return {"status": "pending", "reason": "baseline_must_be_same_asset_raw_or_repaired"}
    try:
        path = local_path(root, rel)
        if not path.is_file() or not baseline.get("sha256") or hash_file(path) != baseline["sha256"]:
            return {"status": "pending", "reason": "baseline_missing_or_changed", "path": rel}
    except OSError:
        return {"status": "pending", "reason": "baseline_unreadable", "path": rel}
    verdict = baseline.get("visualVerdict", "pending")
    return {"status": "pass" if verdict == "pass" else "fail" if verdict == "fail" else "pending",
            "identity_check": "sha256", "path": rel, "sha256": baseline["sha256"],
            "reviewer": browser_row.get("reviewer"), "recorded_at": matched.get("recorded_at")}


def curated_versions(seed):
    """Retain human choices and notes, never reuse stale numeric draft metrics."""
    rows = seed.get("other_versions", []) + ([seed["delivery_candidate"]]
           if isinstance(seed.get("delivery_candidate"), dict) else [])
    out = {}
    for row in rows:
        rel = normalized(row.get("path"))
        if rel:
            out[rel] = {k: row[k] for k in ("visual_review", "baseline_comparison", "notes") if k in row}
    return out


def version_record(root, path, aid, variant, indexes, curated):
    rel = path.relative_to(root).as_posix()
    live = inspect(path)
    record = {"path": rel, "variant": variant, **live}
    audit = indexes["intake"].get(rel)
    a, why = evidence(audit, aid, live, path)
    audit_changed = why in ("hash_mismatch", "size_mismatch")
    record["intake"] = {"status": audit[0].get("status", "pending"), **a} if a else {"status": "pending", "reason": why}
    val = indexes["raw_validation" if variant == "raw" else "processed_validation"].get(rel)
    v, why = evidence(val, aid, live, path, audit_changed)
    if v:
        row = val[0]
        verified, evidence_issue = verified_validation(root, row)
        if verified:
            row = {**row, **verified}
        status = row.get("status", "pending")
        if isinstance(row.get("errors"), int) and row["errors"] > 0:
            status = "failed"
        elif row.get("truncated") or row.get("warnings", 0):
            status = "review" if status != "failed" else status
        elif status == "passed" and row.get("errors") != 0:
            status = "pending"
        # Old summaries can still be displayed, but cannot satisfy readiness.
        if evidence_issue and evidence_issue != "legacy_report_unbound":
            status = "pending"
        record["technical_validation"] = {**v, "status": status, "evidence_verified": bool(verified),
            "sha256": row.get("sha256"),
            "evidence_issue": evidence_issue, "validator_version": row.get("validator_version"),
            **{k: row.get(k) for k in ("errors", "warnings", "infos", "hints", "truncated", "issue_counts", "report")},
            "extension_validation_limited": any(x.get("code") == "UNSUPPORTED_EXTENSION" for x in row.get("issue_counts", []))}
    else:
        record["technical_validation"] = {"status": "pending", "reason": why}
    qa = indexes["browser"].get(rel)
    q, why = evidence(qa, aid, live, path, audit_changed)
    if q:
        row = qa[0]
        verdict = row.get("visualVerdict", "pending")
        record["browser_qa"] = {**q, "load_status": row.get("loadStatus"), "visual_verdict": verdict,
            "reviewer": row.get("reviewer"), "sha256": row.get("sha256"),
            "notes": row.get("notes"), "load_and_first_render_ms": row.get("loadAndFirstRenderMs"),
            "approx_fps": row.get("fps"), "draw_calls": row.get("drawCalls"),
            "rendered_triangles": row.get("renderedTriangles"), "viewport": row.get("viewport"),
            "three_revision": row.get("threeRevision")}
    else:
        record["browser_qa"] = {"visual_verdict": "pending", "reason": why}
        if qa:
            record["browser_qa"].update(reported_visual_verdict=qa[0].get("visualVerdict"),
                                       report_path=qa[2], recorded_at=qa[3])
    record["baseline_comparison"] = baseline_evidence(root, aid, record, qa[0] if qa else {}, q)
    if curated:
        record["curated_review"] = curated
    technical = record["technical_validation"]
    browser = record["browser_qa"]
    record["review_requirements"] = {
        "technical": technical.get("status") != "passed" or not technical.get("evidence_verified"),
        "visual": browser.get("visual_verdict") != "pass" or browser.get("identity_check") != "sha256"
                  or browser.get("load_status") != "rendered" or not review_identity_valid(browser),
        "baseline": record["baseline_comparison"]["status"] not in ("pass", "not_applicable"),
    }
    return record


def blocked(version):
    if version["inspection_errors"] or version.get("external_resource_uris"):
        return True
    if version["technical_validation"]["status"] in ("failed", "validation_failed"):
        return True
    qa = version["browser_qa"]
    review = version.get("curated_review", {}).get("visual_review")
    if isinstance(review, dict):
        review = review.get("status")
    return (qa.get("visual_verdict") in ("fail", "failed", "rejected") or
            qa.get("load_status") in ("failed", "error") or review in ("fail", "failed", "rejected") or
            version.get("baseline_comparison", {}).get("status") == "fail")


def select_candidate(seed, versions):
    selection = seed.get("delivery_candidate")
    if selection is not None and not isinstance(selection, dict):
        return {"path": None, "selection_reason": "malformed_curated_candidate"}
    if isinstance(selection, dict) and selection.get("path") is not None:
        preferred = normalized(selection["path"])
        match = next((x for x in versions if x["path"] == preferred), None)
        if (match and not blocked(match)
                and (selection.get("sha256") is None or selection["sha256"] == match["sha256"])
                and ("variant" not in selection or selection["variant"] == match["variant"])):
            return {"path": preferred, "selection_reason": "curated_candidate", "variant": match["variant"],
                    "sha256": match["sha256"], "bytes": match["bytes"]}
        return {"path": None, "selection_reason": "curated_candidate_missing_or_failed", "requested_path": preferred}
    raw = [x for x in versions if x["variant"] == "raw"]
    if len(raw) == 1 and not blocked(raw[0]):
        return {"path": raw[0]["path"], "variant": "raw", "selection_reason": "sole_raw_provisional",
                "sha256": raw[0]["sha256"], "bytes": raw[0]["bytes"]}
    return {"path": None, "selection_reason": "manual_version_selection_required"}


def discover(root):
    result = defaultdict(list)
    issues = []
    for variant in ("raw", "processed"):
        folder = root / "assets" / variant
        if not folder.is_dir():
            issues.append(f"Missing asset directory: assets/{variant}")
            continue
        for path in sorted(folder.rglob("*")):
            if not path.is_file() or path.suffix.lower() != ".glb":
                continue
            parts = path.relative_to(folder).parts
            if len(parts) < 2 or path.is_symlink() or not path.resolve().is_relative_to(folder.resolve()) or not folder.resolve().is_relative_to(root):
                issues.append(f"Skipped unorganized or external file: {path.relative_to(root)}")
                continue
            result[parts[0]].append((variant, path))
    return result, issues


def eligibility(item):
    """Local checklist only. A separate publish operation must authorize release."""
    selected = next((v for v in item["versions"] if v["path"] == item["delivery_candidate"].get("path")), None)
    blockers = []
    if not selected:
        blockers.append("delivery_candidate_missing_or_rejected")
    else:
        if blocked(selected):
            blockers.append("delivery_candidate_rejected")
        blockers.extend(f"{name}_review_required" for name, pending in selected["review_requirements"].items() if pending)
    raw = [v for v in item["versions"] if v["variant"] == "raw"]
    if len(raw) != 1:
        blockers.append("exactly_one_raw_baseline_required")
    if any(v.get("duplicate_asset_ids") for v in raw):
        blockers.append("duplicate_source_requires_review")
    science = item.get("scientific_review")
    if not (isinstance(science, dict) and science.get("status") == "approved" and selected
            and science.get("sha256") == selected["sha256"] and science.get("reviewer") and science.get("reviewed_at")):
        blockers.append("scientific_review_required")
    if not (item.get("license_status") == "verified" and item.get("commercial_use_approved") is True
            and all(item.get(k) for k in ("source_url", "creator", "license_url", "attribution"))):
        blockers.append("source_and_license_verification_required")
    return {"ready_for_publication": not blockers, "blockers": blockers,
            "selected_path": selected["path"] if selected else None,
            "selected_sha256": selected["sha256"] if selected else None,
            "note": "Readiness is a local review checklist, not publication authorization."}


def generate(root, catalog_path, qa_path):
    root = root.resolve()
    seed = load_json(local_path(root, catalog_path))
    if not isinstance(seed.get("assets"), list):
        raise ValueError("Catalog must contain an assets array")
    curated = {}
    for row in seed["assets"]:
        aid = row.get("asset_id")
        if not isinstance(aid, str) or not aid or aid in curated:
            raise ValueError(f"Invalid or duplicate asset_id: {aid}")
        curated[aid] = row
    discovered, issues = discover(root)
    indexes = read_reports(root, qa_path, issues)
    assets = []
    for aid in sorted(set(discovered) | set(curated)):
        row = curated.get(aid, {})
        paths = discovered.get(aid, [])
        # Only the folder supplies a new ID. No subject, chapter, or license is inferred.
        item = {k: v for k, v in row.items() if k not in MANAGED}
        item.update(asset_id=aid, publishable=False, status="draft_pending_approval")
        item.setdefault("title", next((p.stem for mode, p in paths if mode == "raw"), aid))
        item.setdefault("description", None)
        item.setdefault("concepts", [])
        item.setdefault("tags", [])
        item.setdefault("license_status", "pending_verification")
        item.setdefault("scientific_review", "pending")
        item.setdefault("commercial_use_approved", False)
        reviews = curated_versions(row)
        versions = [version_record(root, p, aid, mode, indexes, reviews.get(p.relative_to(root).as_posix()))
                    for mode, p in paths]
        # The suffix is for display only, not for auto-approval or selection.
        for v in versions:
            if v["variant"] == "processed":
                stem = Path(v["path"]).stem.lower()
                v["variant"] = "optimized" if stem.endswith(".optimized") else "repaired" if stem.endswith(".repaired") else "processed"
        item["versions"] = versions
        item["delivery_candidate"] = select_candidate(row, versions)
        problems = []
        if not paths:
            problems.append("No local GLB files found")
        if sum(mode == "raw" for mode, _ in paths) != 1:
            problems.append("Expected one raw baseline; resolve missing/multiple raw files")
        if aid not in curated:
            problems.append("New asset: educational metadata and provenance require review")
        if not item["delivery_candidate"]["path"]:
            problems.append("No eligible provisional candidate selected")
        if reviews.keys() - {x["path"] for x in versions}:
            problems.append("Curated version notes reference a missing file")
            item["unmatched_curated_reviews"] = {k: reviews[k] for k in sorted(reviews.keys() - {x["path"] for x in versions})}
        item["metadata_issues"] = problems
        assets.append(item)
    # Find exact duplicates across different asset IDs (not merely versions of one asset).
    hashes = defaultdict(set)
    for a in assets:
        for v in a["versions"]:
            if v["variant"] == "raw":
                hashes[v["sha256"]].add(a["asset_id"])
    for a in assets:
        for v in a["versions"]:
            if v["variant"] == "raw" and len(hashes[v["sha256"]]) > 1:
                v["duplicate_asset_ids"] = sorted(hashes[v["sha256"]] - {a["asset_id"]})
                a["metadata_issues"].append("Duplicate raw file detected across assets")
        a["eligibility"] = eligibility(a)
    out = {k: v for k, v in seed.items() if k not in ("assets", "scope", "evidence", "generated_at")}
    out.update(generator_schema_version=2, generated_at=datetime.now(timezone.utc).isoformat(),
               scope="Local draft. Batch context is not automatically assigned to newly discovered assets. No publication authorization.",
               input_catalog=catalog_path, report_warnings=issues,
               evidence_note="Legacy reports are displayed as historical evidence but cannot satisfy readiness. Current technical evidence must match the GLB and immutable report hashes; visual and baseline reviews must match current hashes. Human approvals remain separate. Metrics describe local measurements; GLB inspection does not decode geometry.",
               assets=assets)
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument("--catalog", default="metadata/catalog.json")
    parser.add_argument("--qa", default="reports/browser-qa-report.json")
    args = parser.parse_args()
    root = args.root.resolve()
    try:
        output = local_path(root, "metadata/catalog.generated.json")
        if output == local_path(root, args.catalog):
            raise ValueError("Use the curated source catalog, not the generated output, as input")
        result = generate(root, args.catalog, args.qa)
        output.parent.mkdir(parents=True, exist_ok=True)
        tmp = None
        try:
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=output.parent, delete=False) as f:
                tmp = Path(f.name)
                json.dump(result, f, indent=2, ensure_ascii=False)
                f.write("\n")
            os.replace(tmp, output)
        finally:
            if tmp and tmp.exists():
                tmp.unlink()
        for item in result["assets"]:
            candidate = item["delivery_candidate"]
            version = next((v for v in item["versions"] if v["path"] == candidate["path"]), None)
            validation = version["technical_validation"]["status"] if version else "no_candidate"
            visual = version["browser_qa"]["visual_verdict"] if version else "pending"
            print(f'{item["asset_id"]} | {item["title"]} | {len(item["versions"])} version(s) | {validation} | visual: {visual} | unpublished')
            for issue in item["metadata_issues"]:
                print(f"  NOTE: {issue}")
        for issue in result["report_warnings"]:
            print(f"NOTE: {issue}")
        print(f'\nAssets: {len(result["assets"])} | Versions: {sum(len(x["versions"]) for x in result["assets"])} | Publishable: 0')
        print(f"Generated draft: {output}")
        return 0
    except (OSError, ValueError, TypeError, KeyError, AttributeError) as e:
        print(f"Metadata generation failed: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
