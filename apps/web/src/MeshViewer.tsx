import { useEffect, useId, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Camera, Minus, Plus, RotateCcw } from 'lucide-react';
import { ExpandPreview } from './ProjectPreview.js';
import { hasBottomInlay, type PreparedMesh } from './meshGeometry.js';
import type { CatalogFile } from '@print-pantry/contracts';
import { ModelPalette, type ModelPaletteState } from './ModelPalette.js';

const views = {
  Home: [0.55, -1, 0.58],
  Front: [0, -1, 0],
  Right: [1, 0, 0],
  Top: [0, -0.00001, 1],
  Bottom: [0, -0.00001, -1],
} as const;
type View = keyof typeof views;
type Viewer = {
  view: (preset: View) => void;
  zoom: (inward: boolean) => void;
  recolor: (hexes: string[]) => void;
  snapshot: () => string;
  dispose: () => void;
};

// Orthographic framing uses both axes of the projected box, not just the viewport height.
export function fitCamera(camera: THREE.OrthographicCamera, size: THREE.Vector3, aspect: number) {
  camera.updateMatrixWorld();
  const matrix = camera.matrixWorldInverse.elements;
  const extent = (axis: number) => Math.abs(matrix[axis]) * size.x + Math.abs(matrix[axis + 4]) * size.y + Math.abs(matrix[axis + 8]) * size.z;
  const halfHeight = Math.max(extent(1), extent(0) / aspect, 0.01) / (2 * 0.86);
  camera.top = halfHeight;
  camera.bottom = -halfHeight;
  camera.right = halfHeight * aspect;
  camera.left = -camera.right;
  camera.updateProjectionMatrix();
}

function createViewer(canvas: HTMLCanvasElement, mesh: PreparedMesh, unavailable: () => void, custom = false): Viewer {
  const context = canvas.getContext('webgl2', { antialias: true, alpha: false });
  if (!context) throw new Error('No WebGL 2');
  const renderer = new THREE.WebGLRenderer({ canvas, context });
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3));
  geometry.computeBoundingBox();
  const size = geometry.boundingBox!.getSize(new THREE.Vector3());
  const home = hasBottomInlay(mesh) ? [-0.2, -0.48, -1] : views.Home;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#f1f2ec');
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 8);
  camera.up.set(0, 0, 1);
  camera.position.set(0, -3, 0);
  const controls = new OrbitControls(camera, canvas);
  controls.enablePan = false;
  controls.minZoom = 0.5;
  controls.maxZoom = 8;

  // The sample omits faces. Render those vertices as a point cloud, not a torn surface.
  const colors = mesh.colors && new THREE.BufferAttribute(new Float32Array(mesh.positions.length), 3);
  if (colors) geometry.setAttribute('color', colors);
  const model = mesh.sampled
    ? new THREE.Points(geometry, new THREE.PointsMaterial({ color: colors ? 'white' : '#39634e', vertexColors: !!colors, size: 2, sizeAttenuation: false }))
    : new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({
      color: colors ? 'white' : '#86a68d', vertexColors: !!colors, flatShading: true, roughness: 0.72, side: THREE.DoubleSide,
    }));
  scene.add(model);
  // A top view otherwise loses the vertical sides of raised and engraved text.
  const edges = custom && mesh.dimensions && mesh.dimensions[2] < Math.min(mesh.dimensions[0], mesh.dimensions[1]) * .3
    ? new THREE.LineSegments(new THREE.EdgesGeometry(geometry, 35),
      new THREE.LineBasicMaterial({ color: '#17271f', transparent: true, opacity: .6 }))
    : null;
  if (edges) scene.add(edges);
  const sky = new THREE.HemisphereLight('#fffdf5', '#b1c3b8', 1.35);
  sky.position.set(0, 0, 1);
  const key = new THREE.DirectionalLight('#fff7e8', 3);
  key.position.set(0.4, -0.4, 0.9);
  const rim = new THREE.DirectionalLight('#e4f5ff', 1.1);
  rim.position.set(-0.7, 0.5, 0.45);
  const fill = new THREE.DirectionalLight('#ffffff', 1.65);
  fill.position.set(-0.2, 0.4, -1);
  scene.add(sky, key, rim, fill);

  let frame = 0;
  function draw() {
    frame = 0;
    fitCamera(camera, size, aspect);
    try { renderer.render(scene, camera); }
    catch { unavailable(); }
  }
  function invalidate() {
    if (!frame) frame = requestAnimationFrame(draw);
  }
  let aspect = 1;
  function view(preset: View) {
    camera.position.fromArray(preset === 'Home' ? home : views[preset]).setLength(3);
    camera.zoom = 1;
    controls.update();
    invalidate();
  }
  function resize() {
    const { clientWidth: width, clientHeight: height } = canvas;
    if (!width || !height) return;
    aspect = width / height;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2, 2560 / Math.max(width, height)));
    renderer.setSize(width, height, false);
    invalidate();
  }
  function zoom(inward: boolean) {
    if (inward) controls.dollyIn(0.8);
    else controls.dollyOut(0.8);
  }
  function keyboard(event: KeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const step = Math.PI / 12;
    switch (event.key) {
      case 'ArrowLeft': controls.rotateLeft(step); break;
      case 'ArrowRight': controls.rotateLeft(-step); break;
      case 'ArrowUp': controls.rotateUp(step); break;
      case 'ArrowDown': controls.rotateUp(-step); break;
      case '+': case '=': zoom(true); break;
      case '-': zoom(false); break;
      case 'Home': view('Home'); break;
      default: return;
    }
    event.preventDefault();
  }
  const observer = new ResizeObserver(resize);
  function dispose() {
    cancelAnimationFrame(frame);
    observer.disconnect();
    canvas.removeEventListener('webglcontextlost', unavailable);
    canvas.removeEventListener('keydown', keyboard);
    controls.removeEventListener('change', invalidate);
    controls.dispose();
    geometry.dispose();
    model.material.dispose();
    edges?.geometry.dispose();
    edges?.material.dispose();
    renderer.dispose();
  }
  try {
    canvas.addEventListener('webglcontextlost', unavailable);
    canvas.addEventListener('keydown', keyboard);
    controls.addEventListener('change', invalidate);
    view('Home');
    resize();
    observer.observe(canvas);
  } catch (error) {
    dispose();
    throw error;
  }
  return {
    view, zoom, dispose,
    recolor(hexes) {
      if (!colors || !mesh.colors) return;
      const palette = hexes.map(hex => new THREE.Color(hex));
      mesh.colors.slots.forEach((slot, face) => {
        const { r, g, b } = palette[slot];
        for (let i = 0; i < 3; i++) colors.setXYZ(face * 3 + i, r, g, b);
      });
      colors.needsUpdate = true;
      invalidate();
    },
    snapshot() {
      renderer.render(scene, camera);
      const image = document.createElement('canvas');
      const scale = Math.min(1, 768 / Math.max(canvas.width, canvas.height));
      image.width = Math.max(1, Math.round(canvas.width * scale));
      image.height = Math.max(1, Math.round(canvas.height * scale));
      image.getContext('2d')!.drawImage(canvas, 0, 0, image.width, image.height);
      return image.toDataURL('image/png');
    },
  };
}

const dimension = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 5 });

export default function MeshViewer({ fileName, geometry: mesh, onSnapshot, embedded, onUnavailable, file, palette, hidePalette, custom }: {
  hidePalette?: boolean; custom?: boolean;
  fileName: string; geometry: PreparedMesh; onSnapshot?: (data: string) => void;
  file?: CatalogFile; palette?: ModelPaletteState;
  embedded?: boolean; onUnavailable?: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const viewer = useRef<Viewer>(null);
  const instructions = useId();
  const [failed, setFailed] = useState(false);
  const hexes = mesh.colors?.palette.map((part, slot) =>
    palette?.edits.find(edit => edit.choice.versionId === file?.versionId && edit.choice.slot === slot)?.hex
      ?? palette?.defaultHex ?? part.hex) ?? [];
  const colorKey = hexes.join(',');
  useEffect(() => {
    if (failed) return;
    if (!canvas.current) { setFailed(true); return; }
    try { viewer.current = createViewer(canvas.current, mesh, () => setFailed(true), custom); }
    catch { setFailed(true); }
    return () => {
      viewer.current?.dispose();
      viewer.current = null;
    };
  }, [mesh, failed, custom]);
  useEffect(() => {
    if (colorKey) viewer.current?.recolor(colorKey.split(','));
  }, [mesh, colorKey]);
  useEffect(() => {
    if (failed) onUnavailable?.();
  }, [failed, onUnavailable]);

  if (failed) return <p className="mesh-state" role="alert">3D preview unavailable. Check WebGL support in your browser.</p>;
  return <figure className="mesh-viewer">
    <canvas aria-describedby={instructions} aria-label={`Interactive 3D preview of ${fileName}`} tabIndex={0}
      className="mesh-canvas" role="img" ref={canvas} />
    <div className="mesh-tools" role="group" aria-label="3D view controls">
      {(['Front', 'Right', 'Top', 'Bottom'] as const).map(view =>
        <button key={view} type="button" onClick={() => viewer.current?.view(view)}>{view}</button>)}
      <button type="button" title="Reset view" aria-label="Reset view" onClick={() => viewer.current?.view('Home')}><RotateCcw size={17} /></button>
      <button type="button" title="Zoom out" aria-label="Zoom out" onClick={() => viewer.current?.zoom(false)}><Minus size={17} /></button>
      <button type="button" title="Zoom in" aria-label="Zoom in" onClick={() => viewer.current?.zoom(true)}><Plus size={17} /></button>
      {!embedded && <ExpandPreview />}
      {onSnapshot && <button type="button" title="Attach this render to the AI request" aria-label="Attach this render to the AI request"
        onClick={() => {
          try { if (viewer.current) onSnapshot(viewer.current.snapshot()); }
          catch { setFailed(true); }
        }}><Camera size={18} /></button>}
    </div>
    {mesh.colors?.approximate && <p role="status" className="mesh-state">Some model colors could not be reproduced.</p>}
    {!hidePalette && mesh.colors && file?.versionId && palette && <ModelPalette file={file} state={palette} palette={mesh.colors.palette} hexes={hexes} />}
    <figcaption id={instructions}>
      {!custom && <strong>{mesh.dimensions
        ? `X × Y × Z: ${mesh.dimensions.map(value => dimension.format(value)).join(' × ')} model units`
        : 'Sampled points only. Some surfaces are missing.'}</strong>}
      <span>Drag or use arrow keys to rotate. Scroll, pinch or use + and − to zoom.</span>
    </figcaption>
  </figure>;
}
