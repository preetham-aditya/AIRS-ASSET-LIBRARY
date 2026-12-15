"""Targeted zero-normal repair for static, uncompressed glTF 2.0 GLBs.
No third-party Python dependencies. Never overwrites source or output files.
"""
import argparse
import hashlib
import json
import math
from pathlib import Path
import struct
from collections import Counter

ROOT = Path(__file__).resolve().parents[2]


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read_glb(raw):
    require(len(raw) >= 20 and struct.unpack_from('<4sII', raw) == (b'glTF', 2, len(raw)), 'Invalid GLB 2.0 header')
    chunks = []
    offset = 12
    while offset < len(raw):
        require(offset + 8 <= len(raw), 'Truncated chunk header')
        length, kind = struct.unpack_from('<II', raw, offset)
        offset += 8
        require(length % 4 == 0 and offset + length <= len(raw), 'Invalid chunk length')
        chunks.append((kind, raw[offset:offset+length]))
        offset += length
    require([c[0] for c in chunks] == [0x4E4F534A, 0x004E4942], 'Expected one JSON and one BIN chunk')
    doc = json.loads(chunks[0][1])
    require(len(doc.get('buffers', [])) == 1 and 'uri' not in doc['buffers'][0], 'Only one embedded buffer supported')
    require(not doc.get('extensionsUsed') and not doc.get('extensionsRequired'), 'Extensions are outside this repair tool scope')
    require(not doc.get('animations') and not doc.get('skins'), 'Only static, unskinned models supported')
    require(doc['buffers'][0]['byteLength'] <= len(chunks[1][1]) <= doc['buffers'][0]['byteLength'] + 3, 'Invalid binary buffer length')
    return doc, bytearray(chunks[1][1]), chunks[0][1]


def accessor(doc, binary, index, type_, components):
    a = doc['accessors'][index]
    require(a['type'] == type_ and a['componentType'] in components and not a.get('normalized') and 'sparse' not in a, f'Unsupported accessor {index}')
    v = doc['bufferViews'][a['bufferView']]
    require(v['buffer'] == 0, 'External buffer not supported')
    fmt = {5121:'B', 5123:'H', 5125:'I', 5126:'f'}[a['componentType']]
    unpacker = struct.Struct('<' + fmt * (3 if type_ == 'VEC3' else 1))
    start = v.get('byteOffset', 0) + a.get('byteOffset', 0)
    stride = v.get('byteStride', unpacker.size)
    count = a['count']
    end = start + (count - 1) * stride + unpacker.size
    require(count > 0 and stride >= unpacker.size and 0 <= start < end <= v.get('byteOffset',0) + v['byteLength'] <= len(binary), f'Accessor {index} out of bounds')
    return a, unpacker, start, stride, [unpacker.unpack_from(binary, start + j*stride) for j in range(count)]


def unit(v):
    length = math.hypot(*v)
    return tuple(x/length for x in v) if length > 0 and math.isfinite(length) else None


def cross(a,b,c):
    x,y,z = (b[i]-a[i] for i in range(3))
    u,v,w = (c[i]-a[i] for i in range(3))
    return (y*w-z*v, z*u-x*w, x*v-y*u)


def repair(raw):
    doc, binary, original_json = read_glb(raw)
    primitives = [(mi, pi, p) for mi,m in enumerate(doc.get('meshes',[])) for pi,p in enumerate(m['primitives'])]
    uses = Counter(i for _,_,p in primitives for i in list(p['attributes'].values()) + ([p['indices']] if 'indices' in p else []) + [i for target in p.get('targets',[]) for i in target.values()])
    details = []
    metadata_changed = False
    for mi, pi, prim in primitives:
        attrs = prim['attributes']
        if 'NORMAL' not in attrs:
            continue
        ni = attrs['NORMAL']
        a, packer, start, stride, normals = accessor(doc,binary,ni,'VEC3',{5126})
        require(all(all(math.isfinite(x) for x in n) for n in normals), 'Non-finite normal; manual review needed')
        bad = {j for j,n in enumerate(normals) if n == (0.0,0.0,0.0)}
        if not bad:
            continue
        require(uses[ni] == 1, 'Shared normal accessor; manual review needed')
        require(prim.get('mode',4) == 4 and not prim.get('targets'), 'Only static triangle-list primitives supported')
        _, _, _, _, pos = accessor(doc,binary,attrs['POSITION'],'VEC3',{5126})
        require(len(pos) == len(normals) and all(all(math.isfinite(x) for x in v) for v in pos), 'Invalid positions or count mismatch')
        if 'indices' in prim:
            _, _, _, _, idx = accessor(doc,binary,prim['indices'],'SCALAR',{5121,5123,5125})
            indices = [i[0] for i in idx]
        else:
            indices = list(range(len(pos)))
        require(len(indices)%3 == 0 and all(0<=i<len(pos) for i in indices), 'Invalid triangle indices')
        sums = {j:[0.0,0.0,0.0] for j in bad}
        largest = {}
        for k in range(0,len(indices),3):
            ia,ib,ic = indices[k:k+3]
            hits = bad.intersection((ia,ib,ic))
            if not hits:
                continue
            face = cross(pos[ia],pos[ib],pos[ic])
            length = math.hypot(*face)
            if not length:
                continue
            require(math.isfinite(length), 'Non-finite face normal')
            for j in hits:
                for axis in range(3):
                    sums[j][axis] += face[axis]
                if j not in largest or length > largest[j][0]:
                    largest[j] = (length,face)
        # A duplicated vertex may have a valid normal at exactly the same position.
        missing_positions = {pos[j] for j in bad if j not in largest}
        coincident = {}
        for j,n in enumerate(normals):
            if j not in bad and pos[j] in missing_positions:
                u = unit(n)
                if u is not None:
                    coincident.setdefault(pos[j],u)
        methods = Counter()
        for j in sorted(bad):
            if j in largest:
                n = unit(sums[j]) or unit(largest[j][1])
                method = 'geometry'
            elif pos[j] in coincident:
                n = coincident[pos[j]]
                method = 'coincident_vertex'
            else:
                # This vertex has no nonzero-area incident face. The direction
                # is undefined and has no visible surface to illuminate.
                n = (0.0,0.0,1.0)
                method = 'degenerate_or_unreferenced_fallback'
            packer.pack_into(binary,start+j*stride,*n)
            normals[j] = packer.unpack_from(binary,start+j*stride)
            methods[method] += 1
        # Optional accessor bounds must remain consistent with the new bytes.
        for key,fn in [('min',min),('max',max)]:
            if key in a:
                a[key] = [fn(n[i] for n in normals) for i in range(3)]
                metadata_changed = True
        details.append({'mesh_index':mi,'mesh_name':doc['meshes'][mi].get('name',''),'primitive_index':pi,'normal_accessor':ni,'repaired':len(bad),'methods':dict(methods)})
    require(details, 'No zero-length normals found; no file written')
    # Preserve the original JSON bytes unless accessor bounds needed updating.
    j = json.dumps(doc,ensure_ascii=False,separators=(',',':')).encode('utf-8') if metadata_changed else original_json
    j += b' ' * (-len(j)%4)
    out = struct.pack('<4sII',b'glTF',2,12+8+len(j)+8+len(binary)) + struct.pack('<II',len(j),0x4E4F534A) + j + struct.pack('<II',len(binary),0x004E4942) + binary
    return out,details


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('input',nargs='?',type=Path,default=ROOT/'assets/raw/AIRS-0001/Human Brain.glb')
    parser.add_argument('output',nargs='?',type=Path,default=ROOT/'assets/processed/AIRS-0001/Human Brain.repaired.glb')
    args=parser.parse_args()
    require(args.input.resolve()!=args.output.resolve(), 'Input and output must differ')
    require(not args.output.exists(), 'Output already exists. Use a new output path to preserve prior work.')
    raw=args.input.read_bytes()
    output,details=repair(raw)
    report={'source':str(args.input),'output':str(args.output),'source_sha256':hashlib.sha256(raw).hexdigest(),'output_sha256':hashlib.sha256(output).hexdigest(),'affected_primitives':len(details),'repaired_zero_normals':sum(d['repaired'] for d in details),'fallback_count':sum(d['methods'].get('degenerate_or_unreferenced_fallback',0) for d in details),'details':details,'status':'pending_gltf_validation_and_visual_review'}
    args.output.parent.mkdir(parents=True,exist_ok=True)
    report_path=ROOT/'reports/normal-repair'/ (args.output.name+'.json')
    require(not report_path.exists(),'Repair report already exists. Use a new output filename.')
    report_path.parent.mkdir(parents=True,exist_ok=True)
    with args.output.open('xb') as f:
        f.write(output)
    with report_path.open('x',encoding='utf-8') as f:
        json.dump(report,f,indent=2)
        f.write('\n')
    print(f"Repaired zero normals: {report['repaired_zero_normals']}")
    print(f"Affected primitives: {report['affected_primitives']}")
    print(f"Degenerate/unreferenced fallback normals: {report['fallback_count']}")
    print(f'Output: {args.output}\nReport: {report_path}')

if __name__ == '__main__':
    try:
        main()
    except (OSError,ValueError,KeyError,IndexError,struct.error) as exc:
        raise SystemExit(f'Repair stopped: {exc}')
