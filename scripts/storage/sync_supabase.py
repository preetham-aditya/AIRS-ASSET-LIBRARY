"""Prepare a manifest or explicitly stage AIRS assets in private Supabase Storage.

Python standard library only. Default execution performs NO network requests.
--apply needs server-side environment credentials and an already migrated project.
This tool never publishes assets, approves reviews, overwrites model objects, or
changes an existing selected version/source. See docs/DATABASE.md.
"""
from __future__ import annotations

import argparse
import base64
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import struct
import sys
import tempfile
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit
from urllib.request import Request, HTTPRedirectHandler, build_opener
from uuid import NAMESPACE_URL, uuid5

BUCKET = "airs-models"
SCHEMA = "airs_asset_library"
DEFAULT_LIMIT = 50 * 1024 * 1024
ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$")
HASH = re.compile(r"^[0-9a-f]{64}$")


def now():
    return datetime.now(timezone.utc).isoformat()


def read_json(path):
    value = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(value, dict):
        raise ValueError(f"Expected JSON object: {path.name}")
    return value


def local_path(root, value, *, asset=False):
    if not isinstance(value, str) or not value or "\\" in value:
        raise ValueError("Use a nonempty project-relative path with forward slashes")
    p = PurePosixPath(value)
    if p.is_absolute() or ".." in p.parts or ":" in p.parts[0]:
        raise ValueError("Path must stay inside the project")
    if asset and (len(p.parts) < 4 or p.parts[0] != "assets" or p.parts[1] not in ("raw", "processed")
                  or p.suffix.lower() != ".glb"):
        raise ValueError("Model path must be inside assets/raw or assets/processed")
    resolved = (root / p).resolve()
    if not resolved.is_relative_to(root.resolve()):
        raise ValueError("Path or symlink escapes project")
    return resolved


def hash_bytes(value):
    return hashlib.sha256(value).hexdigest()


def source_snapshot(asset):
    # Reported source/license strings stay unverified evidence. They never fill
    # the authoritative source/creator/license URL fields on their own.
    content = {
        "source_url": asset.get("source_url"), "creator": asset.get("creator"),
        "license_code": asset.get("license_code") or asset.get("license"),
        "license_url": asset.get("license_url"), "attribution": asset.get("attribution"),
        "commercial_use_allowed": asset.get("commercial_use_approved") is True,
        "evidence": {"local_source_evidence": asset.get("source_evidence", {}),
                     "reported_source": asset.get("reported_source"),
                     "reported_license": asset.get("reported_license"),
                     "local_license_status": asset.get("license_status")},
    }
    for key in ("source_url", "creator", "license_code", "license_url", "attribution"):
        if content[key] is not None and not isinstance(content[key], str):
            raise ValueError(f"{asset['asset_id']}: {key} must be a string or null")
    digest = hash_bytes(json.dumps(content, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode())
    return {"id": str(uuid5(NAMESPACE_URL, f"airs:source:{asset['asset_id']}:{digest}")),
            "asset_id": asset["asset_id"], "source_sha256": digest, **content}


def rejected(version):
    curated = version.get("curated_review", {}).get("visual_review")
    if isinstance(curated, dict):
        curated = curated.get("status")
    return (curated in ("fail", "failed", "rejected")
            or version.get("disposition") in ("rejected", "archived")
            or version.get("browser_qa", {}).get("visual_verdict") in ("fail", "failed", "rejected"))


def verified_bytes(root, entry, limit=DEFAULT_LIMIT):
    path = local_path(root, entry["local_path"], asset=True)
    if path.stat().st_size > limit:
        raise ValueError(f"{entry['asset_id']}: model exceeds configured upload limit")
    data = path.read_bytes()
    if len(data) != entry["bytes"] or hash_bytes(data) != entry["sha256"]:
        raise ValueError(f"{entry['asset_id']}: file changed; regenerate the catalog/manifest")
    if len(data) < 20 or struct.unpack("<4sII", data[:12]) != (b"glTF", 2, len(data)):
        raise ValueError(f"{entry['asset_id']}: invalid GLB 2 header")
    return data


def build_manifest(root, catalog=None, *, include_drafts=False, all_versions=False, limit=DEFAULT_LIMIT):
    root = Path(root).resolve()
    config = read_json(root / "airs.config.json") if (root / "airs.config.json").is_file() else {}
    catalog_rel = catalog or config.get("generated_catalog", "metadata/catalog.generated.json")
    catalog_path = local_path(root, catalog_rel)
    doc = read_json(catalog_path)
    if not isinstance(doc.get("assets"), list):
        raise ValueError("Catalog must contain an assets array")
    if all_versions and not include_drafts:
        raise ValueError("--all-versions requires explicit --include-drafts staging")
    manifest = {"schema_version": 1, "generated_at": now(), "catalog": catalog_rel,
                "catalog_sha256": hash_bytes(catalog_path.read_bytes()),
                "mode": "draft_staging" if include_drafts else "published_candidates",
                "network_requests": 0, "publishes_assets": False, "bucket": BUCKET,
                "max_file_bytes": limit, "assets": [], "sources": [], "versions": [],
                "segments": [], "mappings": [], "skipped": []}
    seen = set()
    for asset in doc["assets"]:
        aid = asset.get("asset_id")
        if not isinstance(aid, str) or not ID.fullmatch(aid) or aid in seen:
            raise ValueError("Catalog has an invalid or duplicate asset_id")
        seen.add(aid)
        published = (asset.get("publishable") is True and asset.get("status") == "published"
                     and asset.get("eligibility", {}).get("ready_for_publication") is True)
        if not include_drafts and not published:
            manifest["skipped"].append({"asset_id": aid, "reason": "unpublished; use explicit draft staging for review"})
            continue
        versions = asset.get("versions", [])
        if not isinstance(versions, list):
            raise ValueError(f"{aid}: versions must be an array")
        candidate = asset.get("delivery_candidate")
        if not isinstance(candidate, dict):
            manifest["skipped"].append({"asset_id": aid, "reason": "missing or malformed selected candidate"})
            continue
        if not candidate.get("path"):
            manifest["skipped"].append({"asset_id": aid, "reason": "no selected candidate"})
            continue
        matches = [v for v in versions if v.get("path") == candidate.get("path")]
        if len(matches) != 1 or rejected(matches[0]):
            manifest["skipped"].append({"asset_id": aid, "reason": "missing, ambiguous or rejected selected candidate"})
            continue
        selected = matches[0]
        if (not isinstance(candidate.get("sha256"), str) or not HASH.fullmatch(candidate["sha256"])
                or candidate["sha256"] != selected.get("sha256") or candidate.get("variant") != selected.get("variant")):
            raise ValueError(f"{aid}: selected version checksum or variant disagrees with the registered version")
        if published and not include_drafts:
            readiness = asset["eligibility"]
            technical = selected.get("technical_validation", {})
            if (readiness.get("selected_path") != selected["path"] or readiness.get("selected_sha256") != selected["sha256"]
                    or readiness.get("blockers") != [] or technical.get("status") != "passed"
                    or technical.get("evidence_verified") is not True or technical.get("identity_check") != "sha256"
                    or technical.get("sha256") != selected["sha256"] or technical.get("errors") != 0
                    or technical.get("warnings") != 0 or technical.get("truncated") is not False):
                raise ValueError(f"{aid}: stale publication readiness or technical validation evidence")
        source = source_snapshot(asset)
        entries = []
        hashes = set()
        for version in (versions if all_versions else [selected]):
            if rejected(version):
                manifest["skipped"].append({"asset_id": aid, "path": version.get("path"), "reason": "rejected version"})
                continue
            digest, size, rel = version.get("sha256"), version.get("bytes"), version.get("path")
            if not isinstance(digest, str) or not HASH.fullmatch(digest) or type(size) is not int or size <= 0:
                raise ValueError(f"{aid}: missing or invalid live file identity; regenerate metadata")
            p = local_path(root, rel, asset=True)
            if PurePosixPath(rel).parts[2] != aid:
                raise ValueError(f"{aid}: path belongs to another asset")
            if digest in hashes:
                continue  # Same bytes under different local names are one version.
            hashes.add(digest)
            raw = PurePosixPath(rel).parts[1] == "raw"
            variant = "raw" if raw else version.get("variant", "processed")
            if not raw and variant == "raw":
                variant = "processed"
            if not isinstance(variant, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", variant):
                raise ValueError(f"{aid}: invalid variant")
            entry = {"id": str(uuid5(NAMESPACE_URL, f"airs:version:{aid}:{digest}")),
                     "asset_id": aid, "sha256": digest, "bytes": size, "variant": variant,
                     "requires_baseline": not raw, "storage_bucket": BUCKET,
                     "storage_path": f"{aid}/{digest}/model.glb", "original_filename": p.name,
                     "local_path": rel, "disposition": "candidate", "selected": version is selected,
                     "technical_metadata": {k: version[k] for k in (
                         "mesh_count", "node_count", "estimated_triangles", "animation_count",
                         "texture_count", "required_extensions", "technical_validation", "browser_qa",
                         "baseline_comparison", "curated_review") if k in version}}
            verified_bytes(root, entry, limit)
            entries.append(entry)
        selected_entry = next((e for e in entries if e["sha256"] == selected.get("sha256")), None)
        if selected_entry is None:
            raise ValueError(f"{aid}: selected file missing from verified manifest")
        manifest["assets"].append({"asset_id": aid, "title": asset.get("title") or aid,
            "description": asset.get("description") or "", "tags": asset.get("tags") or [],
            "concepts": asset.get("concepts") or [],
            "educational_limitations": asset.get("educational_limitations") or "",
            "publication_status": "draft", "proposed_version_id": selected_entry["id"],
            "proposed_source_id": source["id"]})
        manifest["sources"].append(source)
        manifest["versions"].extend(entries)
    mappings_rel = config.get("curriculum_mappings")
    included = {a["asset_id"] for a in manifest["assets"]}
    if mappings_rel and included:
        mapping_doc = read_json(local_path(root, mappings_rel))
        seen_segments = set()
        for segment in mapping_doc.get("segments", []):
            sid = segment.get("draft_segment_id") or segment.get("airs_segment_id") or segment.get("segment_id")
            if not isinstance(sid, str) or not sid.strip() or sid in seen_segments:
                raise ValueError("Curriculum mappings have invalid or duplicate segment IDs")
            seen_segments.add(sid)
            links = [m for m in segment.get("asset_mappings", []) if m.get("asset_id") in included]
            if not links:
                continue
            manifest["segments"].append({"segment_id": sid, "airs_segment_id": segment.get("airs_segment_id"),
                "title": segment.get("title") or sid,
                **{k: str(segment.get(k, mapping_doc.get(k))) if segment.get(k, mapping_doc.get(k)) is not None else None
                   for k in ("curriculum", "grade", "subject", "chapter")},
                "review_status": "pending"})
            mapped = set()
            for m in links:
                if m["asset_id"] in mapped or m.get("relevance") not in ("primary", "supporting"):
                    raise ValueError(f"Invalid or duplicate mapping in {sid}")
                mapped.add(m["asset_id"])
                manifest["mappings"].append({"asset_id": m["asset_id"], "segment_id": sid,
                    "relevance": m["relevance"], "rationale": m.get("rationale") or "", "review_status": "pending"})
    manifest["total_bytes"] = sum(e["bytes"] for e in manifest["versions"])
    return manifest


class ApiError(RuntimeError):
    def __init__(self, status, code="request_failed"):
        self.status = status
        self.code = code if isinstance(code, str) and re.fullmatch(r"[A-Za-z_]+", code) else "request_failed"
        super().__init__(f"Supabase request failed (HTTP {status}, {self.code}); no credentials were logged")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None  # Never forward an API key to a redirected host.


class SupabaseClient:
    def __init__(self, url, key):
        u = urlsplit(url)
        if (u.scheme != "https" or not u.hostname or u.username or u.password
                or u.query or u.fragment or u.path not in ("", "/")):
            raise ValueError("SUPABASE_URL must be an HTTPS project origin")
        if not key:
            raise ValueError("Missing server-only SUPABASE_SECRET_KEY (or legacy SUPABASE_SERVICE_ROLE_KEY)")
        self.url = url.rstrip("/")
        self.headers = {"apikey": key, "User-Agent": "AIRS-asset-staging/0.2"}
        if not key.startswith("sb_secret_"):
            try:
                payload = key.split(".")[1]
                claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
            except (ValueError, IndexError):
                raise ValueError("Expected a server secret key or legacy service_role JWT") from None
            if claims.get("role") != "service_role":
                raise ValueError("Uploader requires a server-only service credential")
            self.headers["Authorization"] = f"Bearer {key}"
        self.opener = build_opener(NoRedirect())

    def request(self, method, path, *, data=None, headers=None, max_bytes=2 * 1024 * 1024):
        if not path.startswith("/") or path.startswith("//"):
            raise ValueError("Invalid API path")
        req = Request(self.url + path, data=data, method=method, headers={**self.headers, **(headers or {})})
        try:
            with self.opener.open(req, timeout=60) as response:
                content = response.read(max_bytes + 1)
                if len(content) > max_bytes:
                    raise ValueError("Supabase response exceeded expected size")
                return content
        except HTTPError as e:
            try:
                details = json.loads(e.read(4096))
                code = details.get("code") or details.get("error") or "request_failed"
                status = int(details.get("statusCode", e.code))
            except (ValueError, TypeError, AttributeError):
                code, status = "request_failed", e.code
            raise ApiError(status, code) from None
        except URLError:
            raise RuntimeError("Supabase network request failed; rerun safely after checking the connection") from None

    def json_request(self, method, path, value=None, *, headers=None):
        content = self.request(method, path,
            data=json.dumps(value).encode() if value is not None else None,
            headers={"Content-Type": "application/json", **(headers or {})})
        return json.loads(content) if content else None

    def ensure_private_bucket(self):
        bucket = self.json_request("GET", f"/storage/v1/bucket/{BUCKET}")
        if not isinstance(bucket, dict) or bucket.get("public") is not False:
            raise ValueError("airs-models must already exist as a PRIVATE bucket; apply the reviewed migration first")

    def insert_if_absent(self, table, rows, conflict):
        if not rows:
            return
        allowed = {"assets", "asset_sources", "asset_versions", "storage_receipts", "topic_segments", "asset_segment_mappings"}
        if table not in allowed:
            raise ValueError("Unsupported sync table")
        self.json_request("POST", f"/rest/v1/{table}?on_conflict={quote(conflict, safe=',')}", rows,
            headers={"Content-Profile": SCHEMA, "Prefer": "resolution=ignore-duplicates,return=minimal"})

    def download(self, entry):
        path = f"/storage/v1/object/authenticated/{BUCKET}/{quote(entry['storage_path'], safe='/')}"
        try:
            return self.request("GET", path, max_bytes=entry["bytes"])
        except ApiError as e:
            if e.status == 404 or e.code in ("NoSuchKey", "not_found"):
                return None
            raise

    def put_immutable(self, entry, data):
        if len(data) != entry["bytes"] or hash_bytes(data) != entry["sha256"]:
            raise ValueError("Upload snapshot does not match version identity")
        existing = self.download(entry)
        if existing is None:
            try:
                self.request("POST", f"/storage/v1/object/{BUCKET}/{quote(entry['storage_path'], safe='/')}",
                    data=data, headers={"Content-Type": "model/gltf-binary", "x-upsert": "false", "Cache-Control": "max-age=3600"})
            except ApiError as e:
                # A concurrent uploader may have won. Verify, never overwrite.
                if e.status not in (400, 409):
                    raise
                existing = self.download(entry)
                if existing is None:
                    raise
            remote = existing if existing is not None else self.download(entry)
            action = "uploaded" if existing is None else "already_present"
        else:
            remote, action = existing, "already_present"
        if remote is None or len(remote) != entry["bytes"] or hash_bytes(remote) != entry["sha256"]:
            raise ValueError(f"{entry['asset_id']}: remote bytes do not match immutable path; manual investigation required")
        return action

    def select_initial_candidate(self, asset):
        # Existing selections (including a reviewed production choice) are never overwritten.
        path = (f"/rest/v1/assets?asset_id=eq.{quote(asset['asset_id'], safe='')}"
                "&publication_status=eq.draft&selected_version_id=is.null&current_source_id=is.null")
        return self.json_request("PATCH", path,
            {"selected_version_id": asset["proposed_version_id"], "current_source_id": asset["proposed_source_id"]},
            headers={"Content-Profile": SCHEMA, "Prefer": "return=minimal"})


def apply_manifest(root, manifest, client):
    # Validate ALL local files before the first remote mutation.
    for entry in manifest["versions"]:
        verified_bytes(root, entry, manifest["max_file_bytes"])
    if not manifest["versions"]:
        return {"applied": False, "reason": "No eligible files", "results": []}
    client.ensure_private_bucket()
    client.insert_if_absent("assets", [{k: v for k, v in a.items() if not k.startswith("proposed_")}
                                      for a in manifest["assets"]], "asset_id")
    client.insert_if_absent("asset_sources", manifest["sources"], "id")
    client.insert_if_absent("asset_versions", [{k: v for k, v in e.items() if k not in ("local_path", "selected")}
                                               for e in manifest["versions"]], "id")
    client.insert_if_absent("topic_segments", manifest["segments"], "segment_id")
    client.insert_if_absent("asset_segment_mappings", manifest["mappings"], "asset_id,segment_id")
    result = {"applied": True, "publishes_assets": False, "results": []}
    for entry in manifest["versions"]:
        action = client.put_immutable(entry, verified_bytes(root, entry, manifest["max_file_bytes"]))
        client.insert_if_absent("storage_receipts", [{"version_id": entry["id"], "sha256": entry["sha256"], "bytes": entry["bytes"]}], "version_id")
        result["results"].append({"asset_id": entry["asset_id"], "sha256": entry["sha256"], "action": action})
    for asset in manifest["assets"]:
        client.select_initial_candidate(asset)
    return result


def atomic_json(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    name = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as f:
            name = f.name
            json.dump(obj, f, indent=2, ensure_ascii=False)
            f.write("\n")
        os.replace(name, path)
    finally:
        if name and Path(name).exists():
            Path(name).unlink()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument("--catalog", help="Project-relative generated catalog; default from airs.config.json")
    parser.add_argument("--include-drafts", action="store_true", help="Explicit private staging; does not publish")
    parser.add_argument("--all-versions", action="store_true", help="Stage baseline/source variants too; rejected variants always excluded")
    parser.add_argument("--apply", action="store_true", help="Perform remote writes with server-only environment credentials")
    parser.add_argument("--max-file-mb", type=int, default=50)
    parser.add_argument("--output", default="reports/storage-manifest.json", help="Project-relative plan/report path")
    args = parser.parse_args(argv)
    try:
        if args.max_file_mb <= 0 or args.max_file_mb > 50:
            raise ValueError("Use a file limit between 1 and 50 MiB for the prepared private bucket")
        root = args.root.resolve()
        manifest = build_manifest(root, args.catalog, include_drafts=args.include_drafts,
                                  all_versions=args.all_versions, limit=args.max_file_mb * 1024 * 1024)
        output = local_path(root, args.output)
        if not output.is_relative_to((root / "reports").resolve()):
            raise ValueError("Storage reports must be written under reports/")
        atomic_json(output, manifest)
        print(f"Plan: {len(manifest['assets'])} assets | {len(manifest['versions'])} versions | {manifest['total_bytes']} bytes")
        print(f"Skipped: {len(manifest['skipped'])} | Publication: never automatic")
        if args.apply and manifest["versions"]:
            client = SupabaseClient(os.environ.get("SUPABASE_URL", ""),
                os.environ.get("SUPABASE_SECRET_KEY") or os.environ.get("SUPABASE_SERVICE_ROLE_KEY", ""))
            result = apply_manifest(root, manifest, client)
            atomic_json(output.with_name(output.stem + ".result.json"), result)
            print(f"Applied privately: {len(result['results'])} verified objects. Review approvals remain separate.")
        else:
            print("No network requests made. Inspect the manifest before using --apply.")
        print(f"Report: {output.relative_to(root).as_posix()}")
        return 0
    except (ValueError, OSError, RuntimeError, KeyError, TypeError) as e:
        print(f"Storage sync stopped: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
