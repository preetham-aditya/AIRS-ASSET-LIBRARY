"""Reconcile an acquisition manifest with local downloads and register AIRS drafts."""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import unicodedata
from urllib.parse import unquote, urlsplit, urlunsplit

from ingest import SOURCE_ROOT, audit_tool, metadata_tool, settings


class CatalogIntegrityError(ValueError):
    """An existing catalog conflict prevents reconciliation."""


def tokens(value):
    return tuple(re.findall(r"[^\W_]+", unicodedata.normalize("NFKC", value).casefold()))


def source_key(value):
    if not isinstance(value, str):
        return ""
    try:
        url = urlsplit(value.strip())
    except ValueError:
        return ""
    if url.scheme not in ("https", "http") or not url.hostname:
        return ""
    return urlunsplit(("", url.hostname.lower().removeprefix("www."), url.path.rstrip("/"), url.query, ""))


def manifest_path(value):
    if not value.is_dir():
        return value.resolve()
    paths = sorted(value.glob("*_acquisition_manifest.json"))
    if len(paths) != 1:
        raise ValueError("Specify the manifest path when the batch directory has zero or multiple manifests")
    return paths[0].resolve()


def read_manifest(path):
    manifest = audit_tool.read_object(path)
    batch = manifest.get("batch")
    if not isinstance(batch, str) or not batch.strip():
        raise ValueError("Manifest needs a batch identifier")
    records = []
    for field in ("source_verified_candidates", "unverified_candidates"):
        rows = manifest.get(field, [])
        if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
            raise ValueError(f"Manifest {field} must be an array of records")
        records.extend(rows)
    return batch, manifest.get("target_count"), records


def normalize_record(record, observation):
    """Apply recorded source evidence in memory, preserving the intake manifest."""
    publisher = observation.get("publisher_binary") or {}
    local = observation.get("local_binary") or {}
    digest = publisher.get("publisher_sha256", "")
    if (publisher.get("exact_match") is True and isinstance(digest, str)
            and re.fullmatch(r"[a-f0-9]{64}", digest)
            and digest == publisher.get("local_sha256") == local.get("sha256")
            and source_key(publisher.get("source_url")) == source_key(record.get("original_source_page_url"))
            and not (record.get("sha256") or record.get("file_sha256"))):
        return {**record, "sha256": digest}
    return record


def match_signals(record, source, model):
    expected = record.get("sha256") or record.get("file_sha256")
    if expected:
        return ["manifest_sha256"] if str(expected).lower() == model["sha256"] else []

    identity = model["identity"]
    filename = tokens(Path(model["file"]).stem)
    title = tokens(record["model_title"])
    names = set(tokens(name) for name in model["node_names"] + model["mesh_names"] + identity["scene_names"]
                if isinstance(name, str))
    mesh_words = {word for name in names for word in name}
    manifest_name = record.get("input_file_name")
    listed_name = source.get("published_filename")
    explicit_name = isinstance(manifest_name, str) and filename == tokens(Path(manifest_name).stem)
    observed_name = isinstance(listed_name, str) and filename == tokens(Path(listed_name).stem)
    url_paths = [urlsplit(record.get(field) or "").path.rstrip("/") for field in
                 ("original_source_page_url", "direct_download_url")]
    slugs = [re.sub(r"-[a-f0-9]{8}$", "", unquote(part)) for path in url_paths
             for part in path.split("/")[-2:] if part]
    derived_name = filename == title or any(filename == tokens(slug) for slug in slugs)
    embedded = (identity["asset"].get("extras"), identity["extras"])
    for data in embedded:
        if isinstance(data, dict) and any(source_key(data.get(key)) and
                source_key(data.get(key)) == source_key(record["original_source_page_url"])
                for key in ("source", "source_url", "original_source_page_url")):
            return ["embedded_source_url"]
    if title in names and (derived_name or explicit_name or observed_name):
        return ["embedded_model_title", "matching_filename"]
    if explicit_name or observed_name:
        informative = set(title) - {"a", "an", "on", "of", "in", "the", "and", "with", "left",
                                    "right", "male", "female", "anatomical", "model", "human"}
        extra_identity = source.get("embedded_identity", {})
        joint_count = extra_identity.get("skin_joint_count")
        if joint_count and joint_count in identity["skin_joint_counts"] and informative & mesh_words:
            return ["listed_filename", "embedded_model_terms", "listed_skin_joint_count"]
        if (explicit_name and filename in names) or (informative and informative <= mesh_words):
            return ["listed_filename", "embedded_model_terms"]
    return []


def draft(record, batch, aid, model):
    concepts = record.get("concepts") or []
    creator = record.get("creator_or_organization")
    license_url = record.get("license_terms_url")
    source_url = record["original_source_page_url"]
    attribution = None
    if record.get("attribution_required") and creator and license_url:
        attribution = f"{record['model_title']} by {creator}. {source_url} | {license_url} | Source GLB copied unchanged."
    return {
        "asset_id": aid, "title": record["model_title"], "description": record.get("educational_purpose"),
        "curriculum": "", "grade": "", "chapter": "", "subject": record.get("subject") or "Science",
        "concepts": concepts, "tags": record.get("tags") or concepts,
        "educational_limitations": record.get("known_limitations"),
        "acquisition_batch": batch,
        "acquisition": {"download": model["file"], "sha256": model["sha256"]},
        "reported_source": record.get("source_website"), "source_url": source_url,
        "creator": creator, "reported_license": record.get("license_identifier"), "license_url": license_url,
        "license_evidence_url": record.get("license_evidence_url"), "download_page_url": record.get("download_page_url"),
        "direct_download_url": record.get("direct_download_url"), "attribution": attribution,
        "modifications": [], "license_status": "pending_verification", "scientific_review": "pending",
        "commercial_use_approved": False, "publishable": False, "status": "draft_pending_approval",
    }


@contextmanager
def catalog_lock(path):
    lock = path.with_suffix(path.suffix + ".import.lock")
    with lock.open("xb"):
        pass
    try:
        yield
    finally:
        lock.unlink()


def copy_original(source, destination, digest):
    if destination.exists():
        if destination.is_symlink() or audit_tool.sha256(destination) != digest:
            raise ValueError(f"Existing file differs: {destination}")
        return
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        # Publish the complete, checked copy under its final name without replacing any file.
        with tempfile.NamedTemporaryFile(dir=destination.parent, suffix=".tmp", delete=False) as output:
            temporary = Path(output.name)
            with source.open("rb") as handle:
                shutil.copyfileobj(handle, output)
        if audit_tool.sha256(temporary) != digest:
            raise ValueError(f"Download changed during import: {source}")
        os.link(temporary, destination)
    finally:
        if temporary is not None:
            temporary.unlink()


def reconcile(root, catalog_path, manifest, observations, dry_run):
    batch, target_count, records = read_manifest(manifest)
    downloads = manifest.parent / "downloads"
    if not downloads.is_dir() or downloads.is_symlink() or not downloads.resolve().is_relative_to(manifest.parent):
        raise ValueError(f"Missing downloads directory: {downloads}")
    models, other_files, invalid = {}, [], {}
    for path in sorted(downloads.rglob("*")):
        if not path.is_file():
            continue
        name = path.relative_to(downloads).as_posix()
        if path.is_symlink() or not path.resolve().is_relative_to(downloads.resolve()):
            invalid[name] = ["Linked or external download"]
        elif path.suffix.lower() != ".glb":
            other_files.append(name)
        else:
            model = audit_tool.inspect_glb(path, downloads, float("inf"), include_identity=True)
            if model["errors"]:
                invalid[name] = model["errors"]
            else:
                models[name] = model

    catalog = audit_tool.read_object(catalog_path)
    curated = {}
    for row in catalog["assets"]:
        aid = row["asset_id"].casefold()
        if aid in curated:
            raise CatalogIntegrityError(f"Duplicate catalog asset ID: {row['asset_id']}")
        curated[aid] = row
    existing, _ = metadata_tool.discover(root)
    reserved = set(curated) | {aid.casefold() for aid in existing}
    for variant in ("raw", "processed"):
        folder = root / "assets" / variant
        if folder.is_dir():
            reserved.update(path.name.casefold() for path in folder.iterdir() if path.is_dir())
    next_id = max((int(aid[5:]) for aid in reserved if re.fullmatch(r"airs-[0-9]+", aid)), default=0) + 1
    hashes = defaultdict(set)
    for aid, paths in existing.items():
        for _, path in paths:
            hashes[audit_tool.sha256(path)].add(aid)
    previous = defaultdict(list)
    for row in curated.values():
        acquisition = row.get("acquisition")
        digest = acquisition.get("sha256") if isinstance(acquisition, dict) else None
        if isinstance(digest, str) and re.fullmatch(r"[a-f0-9]{64}", digest):
            # An interrupted copy still reserves the original for its assigned ID.
            hashes[digest].add(row["asset_id"])
        if row.get("acquisition_batch") == batch:
            previous[source_key(row.get("source_url"))].append(row)

    matches, rows, owners = [], [], defaultdict(list)
    record_keys = defaultdict(list)
    for index, record in enumerate(records, 1):
        key = source_key(record.get("original_source_page_url"))
        observation = observations.get(key, {})
        normalized = normalize_record(record, observation)
        title = record.get("model_title")
        gaps = [field for field in ("model_title", "creator_or_organization", "license_identifier",
                                    "educational_purpose", "known_limitations", "concepts") if not record.get(field)]
        if not key:
            gaps.append("original_source_page_url")
        row = {"record": index, "title": title, "source_url": record.get("original_source_page_url"),
               "missing_metadata": gaps}
        rows.append(row)
        if key:
            record_keys[key].append(index)
        if observation.get("disposition") == "deferred_by_batch_scope":
            row["status"] = "deferred"
            matches.append({})
            continue
        candidates = {name: signals for name, model in models.items()
                      if key and isinstance(title, str) and title.strip()
                      and (signals := match_signals(normalized, observation, model))}
        if normalized is not record:
            candidates = {name: ["verified_publisher_sha256"] for name in candidates}
        matches.append(candidates)
        for name in candidates:
            owners[name].append(index)
    pending = []
    for record, row, candidates in zip(records, rows, matches):
        key = source_key(row["source_url"])
        if row.get("status") == "deferred":
            continue
        if not candidates:
            row["status"] = "missing_metadata" if not key or not isinstance(row["title"], str) or not row["title"].strip() else "no_confident_match"
            continue
        if len(candidates) != 1 or len(record_keys[key]) > 1 or any(len(owners[name]) != 1 for name in candidates):
            row.update(status="ambiguous_match", candidates=sorted(candidates))
            continue
        name, signals = next(iter(candidates.items()))
        model = models[name]
        digest = model["sha256"]
        row.update(file=name, sha256=digest, bytes=model["bytes"], match_signals=signals)
        known = previous[key]
        if known:
            if len(known) != 1 or known[0].get("acquisition", {}).get("sha256") != digest:
                row["status"] = "conflicting_prior_registration"
                continue
            item = known[0]
            aid = item["asset_id"]
            name = item["acquisition"]["download"]
        else:
            if hashes[digest]:
                row.update(status="exact_duplicate", duplicate_asset_ids=sorted(hashes[digest]))
                continue
            aid = f"AIRS-{next_id:04d}"
            next_id += 1
            item = draft(record, batch, aid, model)
        relative = Path("assets/raw") / aid / Path(name).name
        destination = root / relative
        if destination.resolve() != destination or not re.fullmatch(r"AIRS-[0-9]+", aid):
            row["status"] = "unsafe_destination"
            continue
        if destination.exists() and (not destination.is_file() or audit_tool.sha256(destination) != digest):
            row["status"] = "conflicting_existing_original"
            continue
        if not known:
            catalog["assets"].append(item)
            hashes[digest].add(aid)
        row.update(asset_id=aid, destination=relative.as_posix(),
                   status="already_registered" if known and destination.is_file()
                   else ("would_register" if dry_run else "reserved"))
        pending.append((row, destination))
    catalog_persistence_error = None
    if not dry_run:
        # Reserve IDs atomically before copying. A retry fills any missing original for the same ID.
        if len(catalog["assets"]) != len(curated):
            try:
                audit_tool.write_atomic(catalog_path, catalog)
            except (OSError, ValueError, TypeError) as error:
                catalog_persistence_error = str(error)
        for row, destination in pending:
            if catalog_persistence_error is not None:
                if row["status"] == "reserved":
                    row["status"] = "not_applied"
                continue
            try:
                copy_original(downloads / row["file"], destination, row["sha256"])
                if row["status"] == "reserved":
                    row["status"] = "registered"
            except (OSError, ValueError) as error:
                row.update(status="copy_failed", error=str(error))
    unmatched = sorted(set(models) - set(owners))
    status_counts = dict(Counter(row["status"] for row in rows))
    if catalog_persistence_error is not None or status_counts.keys() & {
            "conflicting_prior_registration", "conflicting_existing_original", "unsafe_destination", "copy_failed"}:
        outcome, exit_code = "apply_failed", 3
    elif invalid or unmatched or other_files or status_counts.keys() & {
            "missing_metadata", "no_confident_match", "ambiguous_match", "exact_duplicate"}:
        outcome, exit_code = "intake_warnings", 2
    else:
        outcome, exit_code = "ok", 0
    return {"schema_version": 1, "batch": batch, "dry_run": dry_run, "target_count": target_count,
            "manifest_records": len(records),
            "downloaded_glbs": len(models) + sum(Path(name).suffix.lower() == ".glb" for name in invalid),
            "matched_records": sum("file" in row for row in rows),
            "unmatched_files": unmatched, "unexpected_files": other_files, "invalid_files": invalid,
            "records": rows, "status_counts": status_counts, "catalog_persistence_error": catalog_persistence_error,
            "outcome": outcome, "exit_code": exit_code}


def run(root, batch, *, dry_run=False, source_observations=None):
    root = root.resolve()
    manifest = manifest_path(batch)
    catalog = audit_tool.project_path(root, settings(root)["catalog"])
    if catalog.suffix.lower() != ".json" or not catalog.is_relative_to(root / "metadata"):
        raise ValueError("The curated catalog must be a JSON file under metadata/")
    observations = {}
    default_evidence = manifest.parent / "source-evidence/source-evidence-index.json"
    if source_observations is None and default_evidence.is_file():
        source_observations = default_evidence
    if source_observations:
        for row in audit_tool.read_object(source_observations)["observations"]:
            key = source_key(row["source_url"])
            if not key or key in observations:
                raise ValueError("Source observations require unique valid listing URLs")
            observations[key] = row
    if dry_run:
        return reconcile(root, catalog, manifest, observations, True)
    with catalog_lock(catalog):
        return reconcile(root, catalog, manifest, observations, False)


def main(argv=None):
    parser = argparse.ArgumentParser(
        description=__doc__, epilog="Exit codes: 0 clean, 1 fatal, 2 intake warnings, 3 apply or integrity failure.")
    parser.add_argument("batch", type=Path, help="Acquisition manifest or directory containing it and downloads/")
    parser.add_argument("--root", type=Path, default=SOURCE_ROOT)
    parser.add_argument("--dry-run", action="store_true", help="Plan registration without writing files")
    parser.add_argument("--source-observations", type=Path,
                        help="Override the batch source-evidence/source-evidence-index.json observations")
    try:
        args = parser.parse_args(argv)
    except SystemExit as error:
        return 1 if error.code else 0
    try:
        result = run(args.root, args.batch, dry_run=args.dry_run, source_observations=args.source_observations)
    except CatalogIntegrityError as error:
        print(f"Batch import stopped: {error}", file=sys.stderr)
        return 3
    except (OSError, ValueError, KeyError, TypeError, RuntimeError) as error:
        print(f"Batch import stopped: {error}", file=sys.stderr)
        return 1
    print(json.dumps(result, indent=2, ensure_ascii=True))
    return result["exit_code"]


if __name__ == "__main__":
    raise SystemExit(main())
