"""Read-only GLB intake audit. Not a full glTF specification or scientific validator."""
import hashlib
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


def inspect_glb(path):
    size = path.stat().st_size
    result = {'file': path.relative_to(ROOT).as_posix(), 'bytes': size,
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
            if size > 5_000_000:
                warnings.append('Over proposed 5 MB optimized-file target; raw model may still be suitable')
            result.update({'glb_version': version, 'mesh_count': len(meshes), 'node_count': len(nodes),
                           'mesh_names': [x.get('name') for x in meshes], 'node_names': [x.get('name') for x in nodes],
                           'estimated_mesh_triangles': triangles, 'non_triangle_primitives': other_primitives,
                           'material_count': len(model.get('materials', [])), 'texture_count': len(model.get('textures', [])),
                           'image_count': len(model.get('images', [])), 'animation_count': len(model.get('animations', [])),
                           'animation_names': [x.get('name') for x in model.get('animations', [])],
                           'skin_count': len(model.get('skins', [])), 'extensions_used': model.get('extensionsUsed', []),
                           'extensions_required': model.get('extensionsRequired', []), 'external_resource_uris': external})
    except (OSError, ValueError, TypeError, KeyError, AttributeError, struct.error, IndexError) as exc:
        errors.append(str(exc))
    result['status'] = 'failed' if errors else ('review' if warnings else 'basic_checks_passed')
    return result


def main():
    catalog = json.loads((ROOT / 'metadata/catalog.json').read_text(encoding='utf-8'))
    results = []
    hashes = {}
    for asset in catalog['assets']:
        aid = asset['asset_id']
        folder = ROOT / 'assets/raw' / aid
        files = sorted(p for p in folder.glob('*') if p.is_file() and p.suffix.lower() == '.glb')
        entry = {'asset_id': aid, 'title': asset['title']}
        if len(files) != 1:
            entry.update(status='missing_file' if not files else 'multiple_files',
                         files=[p.name for p in files],
                         message='Place exactly one primary GLB in this asset folder.')
        else:
            try:
                entry.update(inspect_glb(files[0]))
                digest = entry['sha256']
                if digest in hashes:
                    entry['duplicate_of'] = hashes[digest]
                    entry['warnings'].append('Identical file hash to an earlier asset')
                    if entry['status'] == 'basic_checks_passed':
                        entry['status'] = 'review'
                else:
                    hashes[digest] = aid
            except OSError as exc:
                entry.update(status='failed', errors=[str(exc)])
        results.append(entry)
        print(f"{aid} | {entry['title']} | {entry['status']}")
    report = {'batch_id': catalog['batch_id'],
              'scope': 'Basic GLB container and metadata checks only. Full validator, visual, scientific, license and browser checks remain pending.',
              'triangle_count_note': 'Counts declared mesh primitives once; does not account for scene instancing or actual rendered geometry.',
              'assets': results}
    out = ROOT / 'reports/intake-report.json'
    out.parent.mkdir(exist_ok=True)
    out.write_text(json.dumps(report, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    print(f'\nReport: {out}')
    return 1 if any(x['status'] in ('failed', 'missing_file', 'multiple_files') for x in results) else 0


if __name__ == '__main__':
    raise SystemExit(main())
