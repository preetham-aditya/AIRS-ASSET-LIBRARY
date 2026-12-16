'use client';

import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import type { Asset, AssetVersion, ModelEvidence } from '../lib/types';

function disposeObject(root: THREE.Object3D): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();
  root.traverse((object) => {
    const mesh = object as THREE.Mesh;
    if (mesh.geometry) geometries.add(mesh.geometry);
    for (const material of Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : []) {
      materials.add(material);
      for (const value of Object.values(material)) if (value instanceof THREE.Texture) textures.add(value);
    }
  });
  geometries.forEach((value) => value.dispose());
  materials.forEach((value) => value.dispose());
  textures.forEach((value) => {
    const data = value.source?.data;
    if (typeof data?.close === 'function') data.close();
    value.dispose();
  });
}

export default function ModelViewer({ asset, version, title = 'Interactive preview', compact = false, onEvidence, deliveryQuery }: {
  asset: Asset; version: AssetVersion; title?: string; compact?: boolean;
  onEvidence?: (evidence: ModelEvidence) => void;
  deliveryQuery?: string;
}) {
  const mount = useRef<HTMLDivElement>(null);
  const callback = useRef(onEvidence);
  callback.current = onEvidence;
  const actions = useRef<{ reset: () => void; zoom: (factor: number) => void; rotate: (angle: number) => void; animate: () => void } | null>(null);
  const [status, setStatus] = useState('Loading model…');
  const [error, setError] = useState('');
  const [metrics, setMetrics] = useState<ModelEvidence | null>(null);
  const [animationPlaying, setAnimationPlaying] = useState(false);

  useEffect(() => {
    const host = mount.current;
    if (!host) return;
    let cancelled = false;
    let renderer: THREE.WebGLRenderer | undefined;
    let controls: OrbitControls | undefined;
    let active: THREE.Object3D | undefined;
    let environment: THREE.WebGLRenderTarget | undefined;
    let resize: ResizeObserver | undefined;
    let mixer: THREE.AnimationMixer | undefined;
    let frame = 0;
    let playing = false;
    let removeContextListener = () => {};
    const abort = new AbortController();
    setStatus('Loading model…'); setError(''); setMetrics(null); setAnimationPlaying(false);
    actions.current = null;
    const evidence: ModelEvidence = { path: version.path, sha256: version.sha256,
      fileBytes: version.bytes, loadStatus: 'failed', threeRevision: THREE.REVISION };
    const start = performance.now();

    async function load() {
      try {
        if (version.file_state !== 'current') throw new Error(version.file_error || 'Run ingestion to update this model.');
        renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'default' });
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
        renderer.outputColorSpace = THREE.SRGBColorSpace;
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        renderer.toneMappingExposure = 1;
        renderer.domElement.setAttribute('aria-label', `${asset.title}, draggable 3D model. Camera controls are below.`);
        host!.replaceChildren(renderer.domElement);
        const contextLost = (event: Event) => {
          event.preventDefault();
          if (!cancelled) {
            setError('The graphics context was lost. Reload the page to restore the preview.');
            setStatus('Preview unavailable');
            callback.current?.({ ...evidence, loadStatus: 'failed', error: 'WebGL context lost' });
          }
        };
        renderer.domElement.addEventListener('webglcontextlost', contextLost);
        removeContextListener = () => renderer?.domElement.removeEventListener('webglcontextlost', contextLost);
        const scene = new THREE.Scene();
        scene.background = new THREE.Color('#eef2f6');
        const room = new RoomEnvironment();
        const pmrem = new THREE.PMREMGenerator(renderer);
        environment = pmrem.fromScene(room, 0.04);
        scene.environment = environment.texture;
        room.dispose(); pmrem.dispose();
        scene.add(new THREE.HemisphereLight(0xffffff, 0x64748b, 1.1));
        const key = new THREE.DirectionalLight(0xffffff, 2);
        key.position.set(4, 5, 7); scene.add(key);
        const fill = new THREE.DirectionalLight(0xffffff, 0.8);
        fill.position.set(-4, 1, -3); scene.add(fill);
        const camera = new THREE.PerspectiveCamera(42, 1, 0.01, 1000);
        controls = new OrbitControls(camera, renderer.domElement);
        controls.enableDamping = true;
        controls.autoRotate = false;
        const adjustSize = () => {
          if (!host || !renderer) return;
          const width = Math.max(1, host.clientWidth), height = Math.max(1, host.clientHeight);
          renderer.setSize(width, height);
          camera.aspect = width / height; camera.updateProjectionMatrix();
        };
        resize = new ResizeObserver(adjustSize); resize.observe(host!); adjustSize();
        const params = new URLSearchParams(deliveryQuery ?? 'view=review');
        params.set('asset_id', asset.asset_id);
        params.set('path', version.path);
        params.set('sha256', version.sha256);
        const response = await fetch(`/api/model?${params}`, { signal: abort.signal, cache: 'no-store' });
        if (!response.ok) {
          const body = await response.json().catch(() => ({}));
          throw new Error(body.error || `The model request failed (${response.status}).`);
        }
        const bytes = await response.arrayBuffer();
        const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (n) => n.toString(16).padStart(2, '0')).join('');
        if (digest !== version.sha256) throw new Error('The displayed file does not match the catalog. Refresh and run ingestion.');
        evidence.sha256 = digest; evidence.fileBytes = bytes.byteLength;
        const manager = new THREE.LoadingManager();
        manager.setURLModifier((url) => {
          if (url.startsWith('blob:') || url.startsWith('data:')) return url;
          throw new Error('External model resources are blocked. Use a self-contained GLB.');
        });
        await MeshoptDecoder.ready;
        const loader = new GLTFLoader(manager).setMeshoptDecoder(MeshoptDecoder);
        const gltf = await loader.parseAsync(bytes, '');
        if (cancelled) { gltf.scenes.forEach(disposeObject); return; }
        active = gltf.scene;
        active.updateMatrixWorld(true);
        scene.add(active);
        const bounds = new THREE.Box3().setFromObject(active);
        const sphere = bounds.getBoundingSphere(new THREE.Sphere());
        if (bounds.isEmpty() || !Number.isFinite(sphere.radius) || sphere.radius <= 0) throw new Error('This model has invalid scene bounds.');
        const fit = () => {
          if (!controls) return;
          const halfFov = THREE.MathUtils.degToRad(camera.fov) / 2;
          const limiting = Math.min(halfFov, Math.atan(Math.tan(halfFov) * camera.aspect));
          const distance = sphere.radius / Math.sin(limiting) * 1.15;
          controls.target.copy(sphere.center);
          camera.position.copy(sphere.center).add(new THREE.Vector3(1, 0.45, 1.8).normalize().multiplyScalar(distance));
          camera.near = Math.max(sphere.radius / 1000, 1e-8);
          camera.far = distance + sphere.radius * 100;
          camera.updateProjectionMatrix();
          controls.minDistance = sphere.radius * 0.1; controls.maxDistance = sphere.radius * 100;
          controls.update(); controls.saveState();
        };
        fit();
        if (gltf.animations.length) mixer = new THREE.AnimationMixer(active);
        const animateAction = mixer && gltf.animations[0] ? mixer.clipAction(gltf.animations[0]) : undefined;
        actions.current = {
          reset: fit,
          zoom: (factor) => { camera.position.sub(controls!.target).multiplyScalar(factor).add(controls!.target); controls!.update(); },
          rotate: (angle) => { camera.position.sub(controls!.target).applyAxisAngle(new THREE.Vector3(0, 1, 0), angle).add(controls!.target); controls!.update(); },
          animate: () => {
            if (!animateAction) return;
            playing = !playing;
            if (playing) animateAction.play();
            animateAction.paused = !playing;
            setAnimationPlaying(playing);
          }
        };
        renderer.render(scene, camera);
        const json = gltf.parser.json;
        let triangles = 0;
        for (const mesh of json.meshes ?? []) for (const primitive of mesh.primitives ?? []) {
          const count = json.accessors?.[primitive.indices ?? primitive.attributes?.POSITION]?.count ?? 0;
          const mode = primitive.mode ?? 4;
          if (mode === 4) triangles += Math.floor(count / 3);
          else if (mode === 5 || mode === 6) triangles += Math.max(0, count - 2);
        }
        evidence.loadStatus = 'rendered';
        evidence.loadAndFirstRenderMs = Math.round(performance.now() - start);
        evidence.drawCalls = renderer.info.render.calls;
        evidence.renderedTriangles = renderer.info.render.triangles;
        evidence.geometry = { meshes: json.meshes?.length ?? 0, meshNodes: (json.nodes ?? []).filter((node: { mesh?: number }) => node.mesh !== undefined).length,
          declaredTriangles: triangles, animations: gltf.animations.length };
        evidence.viewport = { width: host!.clientWidth, height: host!.clientHeight, pixelRatio: renderer.getPixelRatio() };
        setMetrics({ ...evidence }); setStatus('Model ready'); callback.current?.({ ...evidence });
        const clock = new THREE.Clock();
        const render = () => {
          if (cancelled) return;
          const delta = Math.min(clock.getDelta(), 0.1);
          if (!document.hidden) {
            controls?.update();
            if (playing) mixer?.update(delta);
            renderer?.render(scene, camera);
          }
          frame = requestAnimationFrame(render);
        };
        render();
      } catch (reason) {
        if (cancelled || (reason as Error).name === 'AbortError') return;
        const message = reason instanceof Error ? reason.message : 'The model could not load.';
        setError(message); setStatus('Preview unavailable');
        callback.current?.({ ...evidence, loadStatus: 'failed', error: message });
      }
    }
    void load();
    return () => {
      cancelled = true; abort.abort(); cancelAnimationFrame(frame); removeContextListener();
      actions.current = null; resize?.disconnect(); controls?.dispose();
      if (active) { mixer?.stopAllAction(); mixer?.uncacheRoot(active); disposeObject(active); }
      environment?.dispose(); renderer?.dispose(); host.replaceChildren();
    };
  }, [asset.asset_id, asset.title, version.path, version.sha256, version.file_state, version.bytes, version.file_error, deliveryQuery]);

  return <div className={`model-viewer ${compact ? 'compact' : ''}`}>
    <div className="viewer-caption"><span>{title}</span><span className="mono">GLB · {(version.bytes / 1e6).toFixed(2)} MB</span></div>
    <div className="canvas-wrap">
      <div className="canvas-host" ref={mount} data-testid="model-canvas" />
      {status === 'Loading model…' && <div className="viewer-overlay" role="status"><span className="spinner" />Loading {asset.title}…</div>}
      {error && <div className="viewer-overlay viewer-error" role="alert"><strong>Preview unavailable</strong><p>{error}</p></div>}
      <span className="viewport-hint">Drag to rotate · Scroll to zoom</span>
    </div>
    <div className="viewer-toolbar" aria-label={`${title} camera controls`}>
      <div className="camera-buttons">
        <button type="button" disabled={!metrics} onClick={() => actions.current?.rotate(-Math.PI / 8)} aria-label={`Rotate ${title} left`}>↶</button>
        <button type="button" disabled={!metrics} onClick={() => actions.current?.rotate(Math.PI / 8)} aria-label={`Rotate ${title} right`}>↷</button>
        <button type="button" disabled={!metrics} onClick={() => actions.current?.zoom(0.8)} aria-label={`Zoom ${title} in`}>＋</button>
        <button type="button" disabled={!metrics} onClick={() => actions.current?.zoom(1.25)} aria-label={`Zoom ${title} out`}>−</button>
        <button type="button" disabled={!metrics} onClick={() => actions.current?.reset()}>Reset view</button>
        {(metrics?.geometry?.animations ?? 0) > 0 && <button type="button" onClick={() => actions.current?.animate()}>{animationPlaying ? 'Pause' : 'Play'} animation</button>}
      </div>
      <span className={error ? 'status-error' : metrics ? 'status-ready' : 'status-loading'} data-testid="model-status" data-model-sha256={metrics?.sha256} role="status">{status}</span>
    </div>
    {metrics && <div className="viewer-metrics"><span>{metrics.geometry?.meshes.toLocaleString()} meshes</span>
      <span>{metrics.geometry?.declaredTriangles.toLocaleString()} declared triangles</span>
      <span>{metrics.loadAndFirstRenderMs} ms locally</span></div>}
  </div>;
}
