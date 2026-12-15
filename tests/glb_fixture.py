"""Small, real glTF 2 triangle fixtures for processing and integration tests."""
import json
import struct


def triangle_glb(*, zero_normals=False, degenerate=False, opposing_faces=False, mutate=None):
    positions = [0., 0., 0., 1., 0., 0., 0., 1., 0.]
    if degenerate:
        positions = [0.] * 9
    normals = [0., 0., 0. if zero_normals else 1.] * 3
    indices = [0, 1, 2, 0, 2, 1] if opposing_faces else [0, 1, 2]
    binary = struct.pack('<9f9f' + 'H' * len(indices), *positions, *normals, *indices)
    model = {'asset': {'version': '2.0'}, 'scene': 0, 'scenes': [{'nodes': [0]}],
             'nodes': [{'name': 'Triangle', 'mesh': 0}],
             'meshes': [{'name': 'TriangleMesh', 'primitives': [{'attributes': {'POSITION': 0, 'NORMAL': 1}, 'indices': 2}]}],
             'buffers': [{'byteLength': len(binary)}],
             'bufferViews': [{'buffer': 0, 'byteOffset': 0, 'byteLength': 36, 'target': 34962},
                             {'buffer': 0, 'byteOffset': 36, 'byteLength': 36, 'target': 34962},
                             {'buffer': 0, 'byteOffset': 72, 'byteLength': 2 * len(indices), 'target': 34963}],
             'accessors': [{'bufferView': 0, 'componentType': 5126, 'type': 'VEC3', 'count': 3,
                            'min': [0, 0, 0], 'max': [0, 0, 0] if degenerate else [1, 1, 0]},
                           {'bufferView': 1, 'componentType': 5126, 'type': 'VEC3', 'count': 3},
                           {'bufferView': 2, 'componentType': 5123, 'type': 'SCALAR', 'count': len(indices)}]}
    if mutate:
        mutate(model)
    text = json.dumps(model, separators=(',', ':')).encode()
    text += b' ' * (-len(text) % 4)
    binary += b'\0' * (-len(binary) % 4)
    return (struct.pack('<4sII', b'glTF', 2, 28 + len(text) + len(binary)) +
            struct.pack('<II', len(text), 0x4e4f534a) + text +
            struct.pack('<II', len(binary), 0x004e4942) + binary)
