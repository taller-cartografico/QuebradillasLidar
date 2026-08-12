/**
 * Quebradillas — interactive 3D hillshade.
 *
 * Renders the LiDAR DEM (DDEM.tif) as a displaced mesh shaded with a classic
 * hillshade computed in the fragment shader, and drapes the parcel boundary
 * (Geojson Finca.geojson) over it as an unfilled outline.
 *
 * Both assets are produced by tools/prepare_data.py into ./data.
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Line2 } from 'three/addons/lines/Line2.js';
import { LineGeometry } from 'three/addons/lines/LineGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { createProfileTool, createSampler } from './profile.js';
import { createPdfExportTool } from './pdf-export.js';

// Raw values in, raw values out: the hillshade is authored in display space.
THREE.ColorManagement.enabled = false;

const CONFIG = {
  meshLongSide: 1024,          // mesh segments along the longer axis
  // Magenta, not the cyan it started as: the parcel follows the river, so a
  // blue outline sat right on top of the blue drainage and the two merged.
  boundaryColor: 0xff4fd0,
  boundaryLift: 1.0,           // metres above the draped surface, before relief
  // The mesh is a coarser sample of the DEM than the contours were cut from, so
  // lines sitting exactly on the true surface can fall inside it. Lift them.
  contourLift: 1.5,
  // Saturated orange rather than a classic sepia: contours have to stay legible
  // over both the blown-out lit slopes and the near-black shadows of the grey
  // hillshade. Weight descends from major to fine. Over the hypsometric ramp
  // that orange collides with the tan high ground, so the tinted map swaps in a
  // warm white, which holds against green, brown and shadow alike.
  contourStyle: {
    major: { color: 0xff7a12, tinted: 0xfff3e2, opacity: 1 },
    index: { color: 0xef8524, tinted: 0xffeeda, opacity: 0.85 },
    fine: { color: 0xd98b4a, tinted: 0xf6e3ce, opacity: 0.5 },
  },
  // Coarsest metres-per-pixel at which each tier is still legible. Below the
  // threshold the tier is drawn; above it the lines would collapse into a wash.
  contourVisibleBelow: { major: Infinity, index: 1.5, fine: 0.2 },
  waterLift: 1.2,
  // Channel weight tracks contributing area, so the trunk reads as the trunk.
  waterStyle: {
    major: { color: 0x35a7ff, opacity: 1, width: 3.2 },
    mid: { color: 0x2b82cc, opacity: 0.9, width: 2 },
    minor: { color: 0x2463a0, opacity: 0.7, width: 1.2 },
  },
  background: 0x000000,
  // Hypsometric ramp, low to high: the conventional green-yellow-brown-pale
  // sweep. Positions are fractions of the DEM's own elevation range, so the
  // whole ramp is spent on the 215 m actually present rather than on a global
  // scale where this tile would be one flat green.
  hypsometric: [
    [0.00, '#1c4b2c'],
    [0.16, '#2f7a3d'],
    [0.34, '#6fa34a'],
    [0.50, '#b9c164'],
    [0.64, '#dcc271'],
    [0.78, '#c08a52'],
    [0.90, '#a56a44'],
    [1.00, '#e7ddcf'],
  ],
};

const els = {
  body: document.body,
  canvas: document.getElementById('scene'),
  profilePanel: document.getElementById('profile-panel'),
  profileChart: document.getElementById('profile-chart'),
  profileChartWrap: document.getElementById('profile-chart-wrap'),
  profileStats: document.getElementById('profile-stats'),
  profileStart: document.getElementById('profile-start'),
  profileClear: document.getElementById('profile-clear'),
  profileHint: document.getElementById('profile-hint'),
  profileExportPng: document.getElementById('profile-export-png'),
  profileExportCsv: document.getElementById('profile-export-csv'),
  loader: document.getElementById('loader'),
  loaderFill: document.getElementById('loader-fill'),
  loaderStatus: document.getElementById('loader-status'),
  azimuth: document.getElementById('azimuth'),
  azimuthOut: document.getElementById('azimuth-out'),
  altitude: document.getElementById('altitude'),
  altitudeOut: document.getElementById('altitude-out'),
  exaggeration: document.getElementById('exaggeration'),
  exaggerationOut: document.getElementById('exaggeration-out'),
  contrast: document.getElementById('contrast'),
  contrastOut: document.getElementById('contrast-out'),
  boundaryOn: document.getElementById('boundary-on'),
  boundaryXray: document.getElementById('boundary-xray'),
  boundaryWidth: document.getElementById('boundary-width'),
  boundaryWidthOut: document.getElementById('boundary-width-out'),
  terrainOn: document.getElementById('terrain-on'),
  tintOn: document.getElementById('tint-on'),
  modelGroup: document.getElementById('model-group'),
  modelDtm: document.getElementById('model-dtm'),
  modelDsm: document.getElementById('model-dsm'),
  modelNote: document.getElementById('model-note'),
  legend: document.getElementById('legend'),
  legendBar: document.getElementById('legend-bar'),
  legendMax: document.getElementById('legend-max'),
  legendMid: document.getElementById('legend-mid'),
  legendMin: document.getElementById('legend-min'),
  waterOn: document.getElementById('water-on'),
  waterDetail: document.getElementById('water-detail'),
  waterNote: document.getElementById('water-note'),
  contoursOn: document.getElementById('contours-on'),
  contourDetail: document.getElementById('contour-detail'),
  contourNote: document.getElementById('contour-note'),
  exportPdf: document.getElementById('export-pdf'),
  mode3d: document.getElementById('mode-3d'),
  mode2d: document.getElementById('mode-2d'),
  spin: document.getElementById('spin'),
  reset: document.getElementById('reset'),
  panel: document.getElementById('panel'),
  panelToggle: document.getElementById('panel-toggle'),
  mExtent: document.getElementById('m-extent'),
  mCell: document.getElementById('m-cell'),
  mElev: document.getElementById('m-elev'),
  mCrs: document.getElementById('m-crs'),
  mContour: document.getElementById('m-contour'),
  mParcel: document.getElementById('m-parcel'),
};

const VERTEX_SHADER = /* glsl */ `
uniform sampler2D uHeight;
uniform float uZMin;
uniform float uZRange;
uniform float uZMid;
uniform float uDisplace;

varying vec2 vUv;
varying float vMask;

void main() {
  vUv = uv;
  vec4 texel = texture2D(uHeight, uv);
  // 16-bit elevation packed big-endian across R (high byte) and G (low byte).
  float packed = (texel.r * 255.0 * 256.0 + texel.g * 255.0) / 65535.0;
  float elevation = uZMin + packed * uZRange;
  vMask = texel.a;

  // uDisplace, not uZScale: in 2D the mesh flattens while the hillshade keeps
  // its exaggeration, which is what makes a flat shaded-relief map.
  vec3 displaced = position;
  displaced.y = (elevation - uZMid) * uDisplace;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(displaced, 1.0);
}
`;

const FRAGMENT_SHADER = /* glsl */ `
precision highp float;

uniform sampler2D uHeight;
uniform vec2 uTexel;
uniform float uZMin;
uniform float uZRange;
uniform float uZScale;
uniform float uCellX;
uniform float uCellY;
uniform vec3 uSunDir;
uniform float uContrast;
uniform float uAmbient;
uniform vec3 uShadowTint;
uniform sampler2D uRamp;
uniform float uTint;

varying vec2 vUv;
varying float vMask;

float elevationAt(vec2 uv) {
  vec4 texel = texture2D(uHeight, clamp(uv, vec2(0.0), vec2(1.0)));
  float packed = (texel.r * 255.0 * 256.0 + texel.g * 255.0) / 65535.0;
  return uZMin + packed * uZRange;
}

void main() {
  if (vMask < 0.5) discard;

  // Horn's 3x3 kernel. +u is east, +v is north (the PNG's first row is the
  // northern edge of the raster and the texture is flipped on upload).
  float tl = elevationAt(vUv + vec2(-uTexel.x,  uTexel.y));
  float tc = elevationAt(vUv + vec2(       0.0,  uTexel.y));
  float tr = elevationAt(vUv + vec2( uTexel.x,  uTexel.y));
  float ml = elevationAt(vUv + vec2(-uTexel.x,       0.0));
  float mr = elevationAt(vUv + vec2( uTexel.x,       0.0));
  float bl = elevationAt(vUv + vec2(-uTexel.x, -uTexel.y));
  float bc = elevationAt(vUv + vec2(       0.0, -uTexel.y));
  float br = elevationAt(vUv + vec2( uTexel.x, -uTexel.y));

  float dzdEast  = ((tr + 2.0 * mr + br) - (tl + 2.0 * ml + bl)) / (8.0 * uCellX);
  float dzdNorth = ((tl + 2.0 * tc + tr) - (bl + 2.0 * bc + br)) / (8.0 * uCellY);

  // World axes: +X east, +Y up, +Z south — so the north gradient flips sign.
  vec3 normal = normalize(vec3(-dzdEast * uZScale, 1.0, dzdNorth * uZScale));

  float lambert = max(dot(normal, uSunDir), 0.0);
  float shade = uAmbient + (1.0 - uAmbient) * lambert;
  shade = clamp((shade - 0.5) * uContrast + 0.5, 0.0, 1.0);

  // Hypsometric tint: the ramp supplies the fully lit colour and the hillshade
  // modulates it. Sampled per fragment from the elevation texture, not
  // interpolated from the mesh, so the bands follow the DEM and not the
  // tessellation. At uTint = 0 this collapses to the plain grey hillshade.
  float band = clamp((elevationAt(vUv) - uZMin) / uZRange, 0.0, 1.0);
  vec3 ramp = texture2D(uRamp, vec2(band, 0.5)).rgb;
  vec3 lit = mix(vec3(1.0), ramp, uTint);
  vec3 dark = mix(uShadowTint, ramp * 0.10 + uShadowTint * 0.5, uTint);

  vec3 color = mix(dark, lit, shade);
  gl_FragColor = vec4(color, 1.0);
}
`;

/* ------------------------------------------------------------------ */
/* asset loading                                                       */
/* ------------------------------------------------------------------ */

function setProgress(fraction, message) {
  els.loaderFill.style.width = `${Math.round(fraction * 100)}%`;
  if (message) els.loaderStatus.textContent = message;
}

async function fetchWithProgress(url, onProgress) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} → HTTP ${response.status}`);
  const total = Number(response.headers.get('content-length')) || 0;
  if (!response.body || !total) return response.blob();

  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    onProgress(received / total);
  }
  return new Blob(chunks);
}

/**
 * Decode the heightmap a second time, unflipped, into plain pixels.
 *
 * The GPU copy is uploaded flipped and lives in VRAM; the cross-section tool
 * needs to read elevations on the CPU, and re-decoding the blob we already have
 * is cheaper and far less confusing than mirroring every row index.
 */
async function decodeHeightPixels(blob, width, height) {
  let source;
  try {
    source = await createImageBitmap(blob, {
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'none',
    });
  } catch (err) {
    source = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('could not decode terrain.png'));
      img.src = URL.createObjectURL(blob);
    });
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(source, 0, 0);
  return context.getImageData(0, 0, width, height).data;
}

async function loadHeightTexture(url, onProgress) {
  const blob = await fetchWithProgress(url, onProgress);
  let texture;
  try {
    const bitmap = await createImageBitmap(blob, {
      imageOrientation: 'flipY',
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'none',
    });
    texture = new THREE.Texture(bitmap);
    texture.flipY = false;
  } catch (err) {
    const image = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('could not decode terrain.png'));
      img.src = URL.createObjectURL(blob);
    });
    texture = new THREE.Texture(image);
    texture.flipY = true;
  }

  // The packed 16-bit channels must never be blended: interpolating the low
  // byte across a carry produces spikes, so sample nearest texel only.
  texture.magFilter = THREE.NearestFilter;
  texture.minFilter = THREE.NearestFilter;
  texture.generateMipmaps = false;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.colorSpace = THREE.NoColorSpace;
  texture.needsUpdate = true;
  return { texture, blob };
}

/** Expand the ramp's colour stops into a 1D lookup texture. */
function buildRampTexture(stops, width = 256) {
  const parsed = stops.map(([at, hex]) => ({ at, color: new THREE.Color(hex) }));
  const data = new Uint8Array(width * 4);
  for (let i = 0; i < width; i++) {
    const t = i / (width - 1);
    let hi = parsed.findIndex((stop) => stop.at >= t);
    if (hi < 0) hi = parsed.length - 1;
    const lo = Math.max(0, hi - 1);
    const spread = parsed[hi].at - parsed[lo].at;
    const local = spread > 0 ? (t - parsed[lo].at) / spread : 0;
    const color = parsed[lo].color.clone().lerp(parsed[hi].color, local);
    data[i * 4] = Math.round(color.r * 255);
    data[i * 4 + 1] = Math.round(color.g * 255);
    data[i * 4 + 2] = Math.round(color.b * 255);
    data[i * 4 + 3] = 255;
  }
  const texture = new THREE.DataTexture(data, width, 1, THREE.RGBAFormat);
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.needsUpdate = true;
  return texture;
}

/* ------------------------------------------------------------------ */
/* scene                                                               */
/* ------------------------------------------------------------------ */

async function fetchJson(url, hint) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} not found — run ${hint}`);
  return response.json();
}

/**
 * Same as fetchJson, but a missing file means "this layer doesn't exist
 * here" rather than a load failure. The digital surface model is only
 * available where a DSM was actually flown; sites without one — Ciales, for
 * instance — should render exactly as before, not error out.
 */
async function fetchJsonOptional(url) {
  try {
    const response = await fetch(url);
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

async function init() {
  setProgress(0.02, 'reading metadata…');
  const [meta, boundaryData, contourIndex, waterIndex, surfaceIndex] = await Promise.all([
    fetchJson('data/terrain.json', 'tools/prepare_data.py'),
    fetchJson('data/boundary.json', 'tools/prepare_data.py'),
    fetchJson('data/contours.json', 'tools/prepare_contours.py'),
    fetchJson('data/water.json', 'tools/prepare_water.py'),
    fetchJsonOptional('data/surface.json'),
  ]);

  setProgress(0.08, 'loading heightmap…');
  const { texture: heightTexture, blob: heightBlob } = await loadHeightTexture(
    'data/terrain.png',
    (p) => setProgress(0.08 + p * 0.7, `loading heightmap… ${Math.round(p * 100)}%`)
  );

  let surfaceTexture = null;
  if (surfaceIndex) {
    setProgress(0.78, 'loading surface model…');
    ({ texture: surfaceTexture } = await loadHeightTexture('data/surface.png', (p) => {
      setProgress(0.78 + p * 0.06, `loading surface model… ${Math.round(p * 100)}%`);
    }));
  }

  setProgress(0.84, 'loading contours…');
  const contourBuffer = await (await fetchWithProgress('data/contours.bin', (p) => {
    setProgress(0.84 + p * 0.09, `loading contours… ${Math.round(p * 100)}%`);
  })).arrayBuffer();
  const waterBuffer = await (await fetch('data/water.bin')).arrayBuffer();
  setProgress(0.94, 'building terrain…');
  const heightPixels = await decodeHeightPixels(heightBlob, meta.width, meta.height);
  const sampler = createSampler(heightPixels, meta);

  const zMid = (meta.zMin + meta.zMax) / 2;
  const zRange = meta.zMax - meta.zMin;

  const renderer = new THREE.WebGLRenderer({
    canvas: els.canvas,
    antialias: true,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
  renderer.setClearColor(CONFIG.background, 1);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(CONFIG.background);

  const span = Math.max(meta.widthMeters, meta.heightMeters);
  const footprint = meta.validHull && meta.validHull.length
    ? meta.validHull
    : [
      [-meta.widthMeters / 2, -meta.heightMeters / 2],
      [meta.widthMeters / 2, -meta.heightMeters / 2],
      [meta.widthMeters / 2, meta.heightMeters / 2],
      [-meta.widthMeters / 2, meta.heightMeters / 2],
    ];

  const camera = new THREE.PerspectiveCamera(45, window.innerWidth / window.innerHeight, 1, span * 40);
  // Look in from the south-east, high enough for the relief to read.
  const HOME_DIR = new THREE.Vector3(0.36, 0.46, 0.74).normalize();

  // The 2D map looks straight down with north up the screen.
  const mapCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, -span * 10, span * 10);
  mapCamera.position.set(0, span, 0);
  mapCamera.up.set(0, 0, -1);
  mapCamera.lookAt(0, 0, 0);

  /** Size the orthographic frustum so the data footprint fits the viewport. */
  function frameMap(margin = 1.03) {
    let halfX = 0;
    let halfZ = 0;
    for (const [x, z] of footprint) {
      halfX = Math.max(halfX, Math.abs(x));
      halfZ = Math.max(halfZ, Math.abs(z));
    }
    halfX *= margin;
    halfZ *= margin;
    const aspect = window.innerWidth / window.innerHeight;
    let height = halfZ;
    let width = height * aspect;
    if (width < halfX) {
      width = halfX;
      height = width / aspect;
    }
    mapCamera.left = -width;
    mapCamera.right = width;
    mapCamera.top = height;
    mapCamera.bottom = -height;
    mapCamera.updateProjectionMatrix();
  }

  /**
   * Pull the camera back along HOME_DIR until the terrain's bounding box fits
   * the viewport. Solved iteratively because the projected size of an obliquely
   * viewed slab has no tidy closed form, and it has to hold for any aspect
   * ratio from phone-portrait to ultrawide.
   */
  // Margin below 1 deliberately overfills a little: the fit box carries the
  // full elevation range at every hull point, which no real corner reaches.
  function frameTerrain(margin = 0.98) {
    const halfY = (zRange / 2) * uniforms.uDisplace.value;
    const corners = [];
    for (const [x, z] of footprint) {
      corners.push(new THREE.Vector3(x, -halfY, z), new THREE.Vector3(x, halfY, z));
    }
    let distance = span * 1.2;
    for (let pass = 0; pass < 5; pass++) {
      camera.position.copy(HOME_DIR).multiplyScalar(distance);
      camera.lookAt(0, 0, 0);
      camera.updateMatrixWorld(true);
      let extent = 0;
      for (const corner of corners) {
        const ndc = corner.clone().project(camera);
        extent = Math.max(extent, Math.abs(ndc.x), Math.abs(ndc.y));
      }
      distance *= extent * margin;
    }
    camera.position.copy(HOME_DIR).multiplyScalar(distance);
    camera.lookAt(0, 0, 0);
  }

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.06;
  controls.minDistance = span * 0.06;
  controls.maxDistance = span * 6;
  controls.maxPolarAngle = Math.PI * 0.495;
  controls.autoRotateSpeed = 0.45;
  controls.target.set(0, 0, 0);

  // Map mode pans and zooms but never rotates — a tilted map is not a map.
  const mapControls = new OrbitControls(mapCamera, renderer.domElement);
  mapControls.enableDamping = true;
  mapControls.dampingFactor = 0.1;
  mapControls.enableRotate = false;
  mapControls.screenSpacePanning = true;
  mapControls.minZoom = 0.9;
  mapControls.maxZoom = 60;
  mapControls.mouseButtons = { LEFT: THREE.MOUSE.PAN, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
  mapControls.touches = { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_PAN };
  mapControls.target.set(0, 0, 0);
  mapControls.enabled = false;

  // --- terrain mesh ---------------------------------------------------
  const longSide = CONFIG.meshLongSide;
  const aspect = meta.width / meta.height;
  const segX = Math.max(2, Math.round(aspect >= 1 ? longSide : longSide * aspect));
  const segY = Math.max(2, Math.round(aspect >= 1 ? longSide / aspect : longSide));

  const geometry = new THREE.PlaneGeometry(meta.widthMeters, meta.heightMeters, segX, segY);
  geometry.rotateX(-Math.PI / 2); // lie flat: plane +v becomes -Z (north)

  const uniforms = {
    uHeight: { value: heightTexture },
    uTexel: { value: new THREE.Vector2(1 / meta.width, 1 / meta.height) },
    uZMin: { value: meta.zMin },
    uZRange: { value: zRange },
    uZMid: { value: zMid },
    uZScale: { value: parseFloat(els.exaggeration.value) },
    uDisplace: { value: parseFloat(els.exaggeration.value) },
    uCellX: { value: meta.cellSizeX },
    uCellY: { value: meta.cellSizeY },
    uSunDir: { value: new THREE.Vector3() },
    uContrast: { value: parseFloat(els.contrast.value) },
    uAmbient: { value: 0.16 },
    uShadowTint: { value: new THREE.Vector3(0.024, 0.032, 0.05) },
    uRamp: { value: buildRampTexture(CONFIG.hypsometric) },
    uTint: { value: 0 },
  };

  const terrain = new THREE.Mesh(
    geometry,
    new THREE.ShaderMaterial({
      uniforms,
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      side: THREE.DoubleSide,
    })
  );
  terrain.frustumCulled = false;
  scene.add(terrain);

  // --- draped overlays --------------------------------------------------
  // Everything draped on the surface hangs off one group whose Y scale is the
  // vertical exaggeration. Geometry carries true elevation relative to zMid, so
  // flattening the terrain flattens the overlays with it, for free.
  const overlays = new THREE.Group();
  scene.add(overlays);

  const boundary = new THREE.Group();
  overlays.add(boundary);

  const rings = boundaryData.rings.map((ring) => {
    const solid = new Line2(new LineGeometry(), new LineMaterial({
      color: CONFIG.boundaryColor,
      linewidth: parseFloat(els.boundaryWidth.value),
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
    }));
    // Second pass drawn without depth testing: the parcel stays readable when
    // a ridge hides part of it.
    const ghost = new Line2(new LineGeometry(), new LineMaterial({
      color: CONFIG.boundaryColor,
      linewidth: parseFloat(els.boundaryWidth.value),
      transparent: true,
      opacity: 0.22,
      depthTest: false,
      depthWrite: false,
    }));
    ghost.renderOrder = 3;
    solid.renderOrder = 4;
    for (const line of [ghost, solid]) {
      line.frustumCulled = false;
      boundary.add(line);
    }
    return { source: ring, solid, ghost };
  });

  for (const ring of rings) {
    const flat = new Float32Array(ring.source.length * 3);
    for (let i = 0; i < ring.source.length; i++) {
      const [x, elevation, z] = ring.source[i];
      flat[i * 3] = x;
      flat[i * 3 + 1] = elevation - zMid + CONFIG.boundaryLift;
      flat[i * 3 + 2] = z;
    }
    ring.solid.geometry.setPositions(flat);
    ring.ghost.geometry.setPositions(flat);
  }

  // Fat lines size themselves in pixels, so they need the viewport dimensions.
  const fatMaterials = [];

  function updateLineResolution() {
    for (const material of fatMaterials) {
      material.resolution.set(window.innerWidth, window.innerHeight);
    }
  }

  for (const ring of rings) fatMaterials.push(ring.solid.material, ring.ghost.material);

  // --- contour layer ----------------------------------------------------
  // One LineSegments per tier. The polylines are packed back to back in the
  // binary as quantised x/z pairs; elevation is constant along each line and
  // comes from the index, so it never has to be stored per vertex.
  const contours = new THREE.Group();
  overlays.add(contours);

  const contourTiers = contourIndex.tiers.map((tier) => {
    const packed = new Int16Array(contourBuffer, tier.byteOffset,
      tier.vertexCounts.reduce((sum, n) => sum + n, 0) * 2);
    const segmentCount = tier.vertexCounts.reduce((sum, n) => sum + n - 1, 0);
    const positions = new Float32Array(segmentCount * 6);

    let read = 0;
    let write = 0;
    for (let line = 0; line < tier.vertexCounts.length; line++) {
      const count = tier.vertexCounts[line];
      const y = tier.elevationsFeet[line] * contourIndex.footMeters - zMid + CONFIG.contourLift;
      for (let i = 0; i < count - 1; i++) {
        const a = read + i * 2;
        positions[write++] = packed[a] * contourIndex.quant;
        positions[write++] = y;
        positions[write++] = packed[a + 1] * contourIndex.quant;
        positions[write++] = packed[a + 2] * contourIndex.quant;
        positions[write++] = y;
        positions[write++] = packed[a + 3] * contourIndex.quant;
      }
      read += count * 2;
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const style = CONFIG.contourStyle[tier.name] || CONFIG.contourStyle.fine;
    const lines = new THREE.LineSegments(geom, new THREE.LineBasicMaterial({
      color: style.color,
      transparent: true,
      opacity: style.opacity,
      depthWrite: false,
    }));
    lines.frustumCulled = false;
    lines.renderOrder = 1;
    contours.add(lines);
    return { ...tier, lines };
  });

  // --- drainage / runoff layer ------------------------------------------
  // Same packing as the contours, plus a per-vertex elevation: a channel runs
  // downhill, so unlike a contour it cannot carry one height for the whole line.
  const water = new THREE.Group();
  overlays.add(water);

  const waterTiers = waterIndex.tiers.map((tier) => {
    const vertexTotal = tier.vertexCounts.reduce((sum, n) => sum + n, 0);
    const packed = new Int16Array(waterBuffer, tier.byteOffset, vertexTotal * 3);
    const segmentCount = tier.vertexCounts.reduce((sum, n) => sum + n - 1, 0);
    const positions = new Float32Array(segmentCount * 6);

    const at = (vertex, out) => {
      const base = vertex * 3;
      const elevation = waterIndex.elevationBase + packed[base + 2] * waterIndex.quant;
      out[0] = packed[base] * waterIndex.quant;
      out[1] = elevation - zMid + CONFIG.waterLift;
      out[2] = packed[base + 1] * waterIndex.quant;
    };

    const head = [0, 0, 0];
    const tail = [0, 0, 0];
    let vertex = 0;
    let write = 0;
    for (const count of tier.vertexCounts) {
      for (let i = 0; i < count - 1; i++) {
        at(vertex + i, head);
        at(vertex + i + 1, tail);
        positions.set(head, write);
        positions.set(tail, write + 3);
        write += 6;
      }
      vertex += count;
    }

    const style = CONFIG.waterStyle[tier.name] || CONFIG.waterStyle.minor;
    const geom = new LineSegmentsGeometry();
    geom.setPositions(positions);
    const lines = new LineSegments2(geom, new LineMaterial({
      color: style.color,
      linewidth: style.width,
      transparent: style.opacity < 1,
      opacity: style.opacity,
      depthWrite: false,
    }));
    lines.frustumCulled = false;
    lines.renderOrder = 2;
    fatMaterials.push(lines.material);
    water.add(lines);
    return { ...tier, lines };
  });

  updateLineResolution();
  frameTerrain();
  frameMap();
  controls.update();

  // A 200px panel eats a phone screen; start it out of the way.
  if (window.innerWidth < 720) {
    els.panel.classList.add('collapsed');
    els.panelToggle.setAttribute('aria-expanded', 'false');
  }

  // --- view mode ---------------------------------------------------------
  let mode = '3d';

  function activeCamera() {
    return mode === '3d' ? camera : mapCamera;
  }

  function activeControls() {
    return mode === '3d' ? controls : mapControls;
  }

  /** Vertical exaggeration actually applied to geometry — zero on the flat map. */
  function applyRelief() {
    const relief = parseFloat(els.exaggeration.value);
    uniforms.uZScale.value = relief;                       // shading always uses it
    uniforms.uDisplace.value = mode === '3d' ? relief : 0; // geometry does not
    // Epsilon rather than 0: a zero scale makes the group's matrix singular.
    overlays.scale.y = mode === '3d' ? relief : 1e-4;
    // On the flat map the overlays would be coplanar with the mesh, so float
    // them clear of it instead of fighting over the depth buffer.
    overlays.position.y = mode === '3d' ? 0 : 2;
  }

  function setMode(next) {
    if (next === mode) return;
    mode = next;
    const is3d = mode === '3d';

    els.mode3d.classList.toggle('active', is3d);
    els.mode2d.classList.toggle('active', !is3d);
    els.mode3d.setAttribute('aria-pressed', String(is3d));
    els.mode2d.setAttribute('aria-pressed', String(!is3d));
    els.spin.disabled = !is3d;
    if (!is3d) {
      els.spin.checked = false;
      controls.autoRotate = false;
    }

    controls.enabled = is3d;
    mapControls.enabled = !is3d;
    applyRelief();
    if (is3d) frameTerrain();
    else frameMap();
    activeControls().update();
  }

  /** Ground metres covered by one CSS pixel, for scale-dependent contours. */
  function metersPerPixel() {
    if (mode === '2d') {
      return (mapCamera.top - mapCamera.bottom) / mapCamera.zoom / window.innerHeight;
    }
    const distance = camera.position.distanceTo(controls.target);
    return 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2) * distance / window.innerHeight;
  }

  let contourNote = '';

  function updateContours() {
    contours.visible = els.contoursOn.checked;
    const choice = els.contourDetail.value;
    const scale = metersPerPixel();

    let finest = 0;
    for (const tier of contourTiers) {
      const legible = scale < CONFIG.contourVisibleBelow[tier.name];
      const wanted = choice === 'auto' ? legible : tier.stepFeet >= parseFloat(choice);
      tier.lines.visible = wanted;
      if (wanted) finest = finest === 0 ? tier.stepFeet : Math.min(finest, tier.stepFeet);
    }

    const note = finest === 0
      ? 'zoom in to reveal contours'
      : `showing ${finest} ft lines${choice === 'auto' ? ' · zoom for more' : ''}`;
    if (note !== contourNote) {
      contourNote = note;
      els.contourNote.textContent = note;
    }
  }

  function updateWater() {
    water.visible = els.waterOn.checked;
    const floor = parseFloat(els.waterDetail.value);
    let shown = 0;
    for (const tier of waterTiers) {
      tier.lines.visible = tier.minAreaMeters2 >= floor;
      if (tier.lines.visible) shown += tier.polylineCount;
    }
    const hectares = (waterIndex.maxAreaMeters2 / 10000).toFixed(1);
    els.waterNote.textContent = `${shown} channels · largest catchment ${hectares} ha`;
  }

  // --- controls wiring -------------------------------------------------
  function updateSun() {
    const azimuth = THREE.MathUtils.degToRad(parseFloat(els.azimuth.value));
    const altitude = THREE.MathUtils.degToRad(parseFloat(els.altitude.value));
    // Azimuth is clockwise from north; north is -Z in the viewer frame.
    uniforms.uSunDir.value.set(
      Math.sin(azimuth) * Math.cos(altitude),
      Math.sin(altitude),
      -Math.cos(azimuth) * Math.cos(altitude)
    ).normalize();
  }

  function bindRange(input, output, format, apply) {
    const handler = () => {
      output.textContent = format(parseFloat(input.value));
      apply(parseFloat(input.value));
    };
    input.addEventListener('input', handler);
    handler();
  }

  bindRange(els.azimuth, els.azimuthOut, (v) => `${v}°`, updateSun);
  bindRange(els.altitude, els.altitudeOut, (v) => `${v}°`, updateSun);
  bindRange(els.contrast, els.contrastOut, (v) => v.toFixed(2), (v) => {
    uniforms.uContrast.value = v;
  });
  bindRange(els.exaggeration, els.exaggerationOut, (v) => `${v.toFixed(1)}×`, applyRelief);
  bindRange(els.boundaryWidth, els.boundaryWidthOut, (v) => v.toFixed(1), (v) => {
    for (const ring of rings) {
      ring.solid.material.linewidth = v;
      ring.ghost.material.linewidth = v;
    }
  });

  els.boundaryOn.addEventListener('change', () => {
    boundary.visible = els.boundaryOn.checked;
  });
  els.boundaryXray.addEventListener('change', () => {
    for (const ring of rings) ring.ghost.visible = els.boundaryXray.checked;
  });
  els.terrainOn.addEventListener('change', () => {
    terrain.visible = els.terrainOn.checked;
    updateTint();
  });
  els.tintOn.addEventListener('change', updateTint);
  els.contoursOn.addEventListener('change', updateContours);
  els.contourDetail.addEventListener('change', updateContours);
  els.waterOn.addEventListener('change', updateWater);
  els.waterDetail.addEventListener('change', updateWater);
  els.mode3d.addEventListener('click', () => setMode('3d'));
  els.mode2d.addEventListener('click', () => setMode('2d'));
  els.spin.addEventListener('change', () => {
    controls.autoRotate = els.spin.checked;
  });
  els.reset.addEventListener('click', () => {
    controls.autoRotate = false;
    els.spin.checked = false;
    if (mode === '3d') {
      controls.target.set(0, 0, 0);
      frameTerrain();
    } else {
      mapControls.target.set(0, 0, 0);
      mapCamera.position.set(0, span, 0);
      mapCamera.zoom = 1;
      frameMap();
    }
    activeControls().update();
  });
  els.panelToggle.addEventListener('click', () => {
    const collapsed = els.panel.classList.toggle('collapsed');
    els.panelToggle.setAttribute('aria-expanded', String(!collapsed));
  });

  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    frameMap();
    renderer.setSize(window.innerWidth, window.innerHeight);
    updateLineResolution();
  });

  // --- hypsometric tint --------------------------------------------------
  function buildLegend(zMin, zMax) {
    const stops = CONFIG.hypsometric
      .map(([at, hex]) => `${hex} ${(at * 100).toFixed(1)}%`)
      .join(', ');
    els.legendBar.style.background = `linear-gradient(to top, ${stops})`;
    const feet = (metres) => Math.round(metres / contourIndex.footMeters).toLocaleString();
    els.legendMax.textContent = feet(zMax);
    els.legendMid.textContent = feet((zMin + zMax) / 2);
    els.legendMin.textContent = feet(zMin);
  }

  function updateTint() {
    const tinted = els.tintOn.checked;
    uniforms.uTint.value = tinted ? 1 : 0;
    // Nothing to read the ramp against once the surface is hidden.
    els.legend.hidden = !(tinted && els.terrainOn.checked);
    // The legend has to describe whichever model is actually on screen —
    // applyModel refreshes it on a model switch, but turning the tint on
    // afterwards needs its own refresh, or it keeps showing the range from
    // the last time this ran.
    if (tinted) {
      const dsm = activeModel === 'dsm' && surfaceIndex;
      buildLegend(dsm ? surfaceIndex.zMin : meta.zMin, dsm ? surfaceIndex.zMax : meta.zMax);
    }
    for (const tier of contourTiers) {
      const style = CONFIG.contourStyle[tier.name] || CONFIG.contourStyle.fine;
      // Only while the tinted surface is actually behind them.
      const useTinted = tinted && els.terrainOn.checked;
      tier.lines.material.color.setHex(useTinted ? style.tinted : style.color);
    }
  }

  // --- surface model (DTM / DSM) -----------------------------------------
  // Both height sources sit on the exact same grid and mesh, so switching is
  // just a texture + decode-range swap. uZMid stays fixed to the DTM's
  // midpoint always — it is the vertical reference frame the whole scene
  // (camera framing, contours, drainage, the boundary) is built in, so a
  // DSM canopy correctly renders as sitting above the DTM ground rather than
  // being re-centred around its own range.
  let activeModel = 'dtm';

  function applyModel(which) {
    if (which === 'dsm' && !surfaceTexture) which = 'dtm';
    activeModel = which;
    const dsm = which === 'dsm';
    const zMin = dsm ? surfaceIndex.zMin : meta.zMin;
    const zMax = dsm ? surfaceIndex.zMax : meta.zMax;

    uniforms.uHeight.value = dsm ? surfaceTexture : heightTexture;
    uniforms.uZMin.value = zMin;
    uniforms.uZRange.value = Math.max(zMax - zMin, 1e-6);

    els.modelDtm.classList.toggle('active', !dsm);
    els.modelDsm.classList.toggle('active', dsm);
    els.modelDtm.setAttribute('aria-pressed', String(!dsm));
    els.modelDsm.setAttribute('aria-pressed', String(dsm));

    els.mElev.textContent = `${zMin.toFixed(0)} – ${zMax.toFixed(0)} m`;
    els.modelNote.hidden = !dsm;
    if (dsm) {
      els.modelNote.textContent = `${(surfaceIndex.validFraction * 100).toFixed(0)}% of the tile — `
        + `the DSM covers the surveyed parcel, not the full DTM extent`;
    }
    if (els.tintOn.checked) buildLegend(zMin, zMax);
  }

  if (surfaceTexture) {
    els.modelGroup.hidden = false;
    els.modelDtm.addEventListener('click', () => applyModel('dtm'));
    els.modelDsm.addEventListener('click', () => applyModel('dsm'));
  }

  buildLegend(meta.zMin, meta.zMax);

  // --- cross-section tool -------------------------------------------------
  const profile = createProfileTool({
    renderer,
    overlays,
    meta,
    sampler,
    zMid,
    els,
    getMode: () => mode,
    setMode,
    mapControls,
    getCamera: activeCamera,
    getControls: activeControls,
    metersPerPixel,
  });
  fatMaterials.push(...profile.materials);
  updateLineResolution();

  // --- layered PDF export --------------------------------------------------
  const pdfExport = createPdfExportTool({
    renderer, scene, mapCamera, terrain, overlays, boundary, contours, water, uniforms,
    footprint, meta, contourIndex, contourBuffer, waterIndex, waterBuffer, boundaryData, els,
    boundaryColor: CONFIG.boundaryColor,
    contourStyle: CONFIG.contourStyle,
    waterStyle: CONFIG.waterStyle,
    hypsometric: CONFIG.hypsometric,
  });
  els.exportPdf.addEventListener('click', () => pdfExport.exportPdf(els.exportPdf));

  // --- metadata readout -------------------------------------------------
  const crsMatch = /PROJCS\["([^"]+)"/.exec(meta.crs || '');
  els.mExtent.textContent = `${Math.round(meta.widthMeters)} × ${Math.round(meta.heightMeters)} m`;
  els.mCell.textContent = `${meta.cellSizeX} m`;
  els.mCrs.textContent = crsMatch ? crsMatch[1] : 'projected';
  els.mContour.textContent = `${contourIndex.intervalFeet} ft · ${contourIndex.levelCount} levels`;
  if (els.mParcel) els.mParcel.textContent = boundaryData.parcelLabel || `${boundaryData.ringCount} ring(s)`;

  // Debug handle: useful for poking at the scene from the console.
  window.quebradillas = {
    THREE, renderer, scene, camera, controls, mapCamera, mapControls,
    uniforms, terrain, overlays, boundary, contours, water, meta, contourIndex, waterIndex,
    surfaceIndex, heightTexture, surfaceTexture,
    setMode: (next) => setMode(next),
    setModel: (next) => applyModel(next),
  };

  // --- run ---------------------------------------------------------------
  applyModel('dtm');
  applyRelief();
  updateContours();
  updateWater();
  updateTint();
  renderer.compile(scene, camera);
  setProgress(1, 'ready');
  requestAnimationFrame(() => els.loader.classList.add('done'));

  renderer.setAnimationLoop(() => {
    activeControls().update();
    updateContours();
    profile.tick();
    renderer.render(scene, activeCamera());
  });
}

init().catch((err) => {
  console.error(err);
  els.loaderStatus.textContent = err.message || 'failed to load';
  els.loaderStatus.classList.add('error');
});
