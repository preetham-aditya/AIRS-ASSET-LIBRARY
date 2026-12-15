"""Discovery-driven AIRS GLB intake audit (Python 3.10+, standard library).
Run from the project root: python scripts/audit_glb_v2.py
Optional --catalog supplies display titles and expected IDs, never limits discovery.
Reads original assets only. Does not repair, compress, or approve models.
"""
import argparse
from collections import defaultdict
from datetime import datetime, timezone
import hashlib
import os
import sys
import tempfile
import json
import struct
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
JSON_CHUNK = 0x4E4F534A
BIN_CHUNK = 0x004E4942
MAX_JSON = 64 * 1024 * 1024


def sha256(path):
    h = hashlib.sha256()
    with path.open('rb') as f:
        for block in iter(lambda: f.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def inspect_glb(path, root, size_target, *, include_identity=False):
    size = path.stat().st_size
    result = {'file': path.relative_to(root).as_posix(), 'bytes': size,
              'sha256': sha256(path), 'errors': [], 'warnings': []}
    errors, warnings = result['errors'], result['warnings']
    try:
        with path.open('rb') as f:
            header = f.read(12)
            if len(header) != 12:
                raise ValueError('Truncated GLB header')
            magic, version, declared = struct.unpack('<4sII', header)
            if magic != b'glTF' or version != 2 or declared != size:
                raise ValueError('Invalid magic, GLB version, or declared file length')
            chunks = []
            model = None
            bin_size = None
            while f.tell() < size:
                raw = f.read(8)
                if len(raw) != 8:
                    raise ValueError('Truncated chunk header')
                length, kind = struct.unpack('<II', raw)
                if length % 4 or f.tell() + length > size:
                    raise ValueError('Misaligned or truncated GLB chunk')
                chunks.append(kind)
                if len(chunks) == 1 and kind != JSON_CHUNK:
                    raise ValueError('First chunk is not JSON')
                if kind == JSON_CHUNK:
                    if model is not None or length > MAX_JSON:
                        raise ValueError('Duplicate or excessively large JSON chunk')
                    model = json.loads(f.read(length).decode('utf-8'))
                else:
                    if kind == BIN_CHUNK:
                        if bin_size is not None or len(chunks) != 2:
                            raise ValueError('Duplicate or incorrectly positioned BIN chunk')
                        bin_size = length
                    f.seek(length, 1)
            if not isinstance(model, dict) or model.get('asset', {}).get('version') != '2.0':
                raise ValueError('Missing or invalid glTF 2.0 asset metadata')
            buffers = model.get('buffers', [])
            for i, b in enumerate(buffers):
                if 'uri' not in b and (i != 0 or bin_size is None or not 0 <= bin_size - b['byteLength'] <= 3):
                    errors.append(f'Buffer {i}: missing or inconsistent embedded BIN data')
            external = [item['uri'] for group in ('buffers', 'images') for item in model.get(group, [])
                        if 'uri' in item and not item['uri'].startswith('data:')]
            if external:
                warnings.append('External resource references: model may not be self-contained; not fetched')
            meshes, nodes, accessors = model.get('meshes', []), model.get('nodes', []), model.get('accessors', [])
            triangles = 0
            other_primitives = 0
            for mesh in meshes:
                for p in mesh.get('primitives', []):
                    idx = p.get('indices', p.get('attributes', {}).get('POSITION'))
                    if not isinstance(idx, int) or not 0 <= idx < len(accessors):
                        errors.append('Primitive has missing or invalid index/POSITION accessor')
                        continue
                    count = accessors[idx]['count']
                    if type(count) is not int or count < 0:
                        errors.append('Invalid accessor count')
                        continue
                    mode = p.get('mode', 4)
                    if mode == 4:
                        triangles += count // 3
                        if count % 3:
                            warnings.append('Triangle primitive count is not divisible by three')
                    elif mode in (5, 6):
                        triangles += max(count - 2, 0)
                    else:
                        other_primitives += 1
            if not meshes:
                warnings.append('No meshes found')
            if size > size_target:
                warnings.append(f'Over proposed {size_target:,}-byte delivery target; raw model may still be suitable')
            result.update({'glb_version': version, 'mesh_count': len(meshes), 'node_count': len(nodes),
                           'mesh_names': [x.get('name') for x in meshes], 'node_names': [x.get('name') for x in nodes],
                           'estimated_mesh_triangles': triangles, 'non_triangle_primitives': other_primitives,
                           'material_count': len(model.get('materials', [])), 'texture_count': len(model.get('textures', [])),
                           'image_count': len(model.get('images', [])), 'animation_count': len(model.get('animations', [])),
                           'animation_names': [x.get('name') for x in model.get('animations', [])],
                           'skin_count': len(model.get('skins', [])), 'extensions_used': model.get('extensionsUsed', []),
                           'extensions_required': model.get('extensionsRequired', []), 'external_resource_uris': external})
            if include_identity:
                result['identity'] = {
                    'asset': model['asset'], 'extras': model.get('extras'),
                    'scene_names': [scene.get('name') for scene in model.get('scenes', [])],
                    'skin_joint_counts': [len(skin.get('joints', [])) for skin in model.get('skins', [])],
                }
    except (OSError, ValueError, TypeError, KeyError, AttributeError, struct.error, IndexError) as exc:
        errors.append(str(exc))
    result['status'] = 'failed' if errors else ('review' if warnings else 'basic_checks_passed')
    return result



def project_path(root, value):
    p = (root / value).resolve()
    if not p.is_relative_to(root):
        raise ValueError(f'Path outside project: {value}')
    return p


def read_object(path):
    data = json.loads(path.read_text(encoding='utf-8-sig'))
    if not isinstance(data, dict):
        raise ValueError(f'Expected JSON object: {path}')
    return data


def discover(root):
    base = root / 'assets/raw'
    if not base.is_dir() or not base.resolve().is_relative_to(root):
        raise ValueError('Missing or external assets/raw directory')
    groups = defaultdict(list)
    issues = []
    for path in sorted(base.rglob('*')):
        if not path.is_file() or path.suffix.lower() != '.glb':
            continue
        parts = path.relative_to(base).parts
        if len(parts) < 2 or not path.resolve().is_relative_to(base.resolve()) or path.is_symlink():
            issues.append(f'Unorganized or external GLB: {path.relative_to(root).as_posix()}')
            continue
        groups[parts[0]].append(path)
    return groups, issues


def audit(root, catalog=None, previous=None, size_target=5_000_000, triangle_target=100_000):
    root = root.resolve()
    if size_target <= 0 or triangle_target <= 0:
        raise ValueError('Targets must be positive')
    seed = read_object(project_path(root, catalog)) if catalog else {}
    titles = {}
    if not isinstance(seed.get('assets', []), list):
        raise ValueError('Curated catalog assets must be an array')
    for asset in seed.get('assets', []):
        aid = asset.get('asset_id')
        if not isinstance(aid, str) or not aid or aid in titles or '/' in aid or '\\' in aid or aid in ('.', '..'):
            raise ValueError(f'Invalid or duplicate curated ID: {aid}')
        titles[aid] = asset.get('title') or aid
    groups, issues = discover(root)
    previous_rows = (previous or {}).get('assets', [])
    old = {x['file']: x for x in previous_rows if x.get('file') and x.get('sha256')}
    # Preserve missing known IDs across runs.
    known = set(titles) | {x['asset_id'] for x in previous_rows if x.get('asset_id')}
    if not groups and not known and not issues:
        issues.append('No raw GLBs found')
    results = []
    hashes = defaultdict(list)
    for aid in sorted(set(groups) | known):
        files = groups.get(aid, [])
        if not files:
            results.append({'asset_id': aid, 'title': titles.get(aid, aid), 'status': 'missing_file',
                            'files': [], 'message': 'Previously known or curated asset has no raw GLB.'})
            continue
        for path in files:
            rel = path.relative_to(root).as_posix()
            entry = {'asset_id': aid, 'title': titles.get(aid, path.stem), 'file': rel}
            try:
                entry.update(inspect_glb(path, root, size_target))
            except OSError as exc:
                entry.update(status='failed', errors=[str(exc)], warnings=[])
            if len(files) > 1:
                entry['warnings'].append('Multiple raw GLBs in one asset folder; select exactly one primary before ingestion')
                if entry['status'] != 'failed':
                    entry['status'] = 'multiple_files'
            digest = entry.get('sha256')
            if digest:
                hashes[digest].append(entry)
            prior = old.get(rel)
            entry['previous_intake'] = ('unavailable' if not prior else
                'unchanged' if digest and digest == prior.get('sha256') else 'changed')
            # A second audit is not fresh validation; retain prior outstanding flags.
            # Future ingestion orchestration can reconcile them against hash-bound QA.
            entry['revalidation_required'] = (entry['previous_intake'] != 'unchanged' or
                                              bool((prior or {}).get('revalidation_required')))
            reasons = []
            if entry.get('bytes', 0) > size_target:
                reasons.append('file_size_above_target')
            if entry.get('estimated_mesh_triangles', 0) > triangle_target:
                reasons.append('triangle_count_above_target')
            entry['optimization_review'] = {'suggested': bool(reasons), 'reasons': reasons,
                'note': 'Soft review thresholds only; not an optimization or approval decision.'}
            results.append(entry)
    for identical in hashes.values():
        ids = {x['asset_id'] for x in identical}
        if len(ids) > 1:
            for entry in identical:
                entry['duplicate_asset_ids'] = sorted(ids - {entry['asset_id']})
                entry['warnings'].append('Identical SHA-256 across asset IDs')
                if entry['status'] == 'basic_checks_passed':
                    entry['status'] = 'review'
    statuses = ('basic_checks_passed', 'review', 'failed', 'missing_file', 'multiple_files')
    summary = {status: sum(x['status'] == status for x in results) for status in statuses}
    return {'schema_version': 2, 'batch_id': seed.get('batch_id', (previous or {}).get('batch_id')),
            'generated_at': datetime.now(timezone.utc).isoformat(),
            'scope': 'Basic raw GLB container and metadata checks only. Full glTF validation, visual, scientific and license approval remain separate.',
            'triangle_count_note': 'Counts declared mesh primitives once; does not account for scene instancing or actual rendered geometry.',
            'thresholds': {'size_bytes': size_target, 'declared_triangles': triangle_target},
            'asset_count': len(set(groups) | known), 'file_count': sum(len(x) for x in groups.values()),
            'summary': summary, 'discovery_issues': issues, 'assets': results}


def write_atomic(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=path.parent, delete=False) as f:
            tmp = Path(f.name)
            json.dump(data, f, indent=2, ensure_ascii=False)
            f.write('\n')
        os.replace(tmp, path)
    finally:
        if tmp is not None and tmp.exists():
            tmp.unlink()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=ROOT)
    parser.add_argument('--catalog', help='Optional curated catalog path relative to project root')
    parser.add_argument('--size-target', type=int, default=5_000_000)
    parser.add_argument('--triangle-target', type=int, default=100_000)
    args = parser.parse_args()
    root = args.root.resolve()
    try:
        out = project_path(root, 'reports/intake-report.json')
        previous = read_object(out) if out.exists() else None
        report = audit(root, args.catalog, previous, args.size_target, args.triangle_target)
        # Preserve a prior snapshot before replacing the canonical report.
        if previous is not None:
            stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
            backup = project_path(root, f'reports/intake-history/intake-{stamp}.json')
            write_atomic(backup, previous)
            print(f'Previous report archived: {backup}')
        write_atomic(out, report)
        for row in report['assets']:
            print(f"{row['asset_id']} | {row['title']} | {row['status']} | {row.get('previous_intake', 'missing')}")
            if row.get('revalidation_required'):
                print('  NOTE: New/changed or previously flagged file; verify fresh validation and QA before relying on previous evidence.')
        for issue in report['discovery_issues']:
            print(f'NOTE: {issue}')
        print(f"\nAssets: {report['asset_count']} | Raw files: {report['file_count']}")
        print(' | '.join(f'{k}: {v}' for k, v in report['summary'].items()))
        print(f'Report: {out}')
        return 1 if report['discovery_issues'] or any(report['summary'][s] for s in ('failed', 'missing_file', 'multiple_files')) else 0
    except (OSError, ValueError, TypeError, KeyError, AttributeError) as exc:
        print(f'Intake audit failed: {exc}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
