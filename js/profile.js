/**
 * Cross-section tool.
 *
 * The user draws a line over the map; the terrain profile along it is sampled
 * from the DEM and redrawn on every pointer move, and can be exported as a PNG
 * chart or a CSV of the samples.
 *
 * Elevations come from a CPU-side copy of the heightmap rather than the GPU
 * texture, so a sample is exact and costs nothing to read.
 */

import * as THREE from 'three';
import { Line2 } from 'three/addons/lines/Line2.js';
import { LineGeometry } from 'three/addons/lines/LineGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';

const FOOT = 0.3048;
const SECTION_COLOR = 0xffffff;
// Sampling finer than the DEM's own cell only interpolates, so the grid size is
// the target. The cap exists only to bound an absurdly long zig-zag path.
const MAX_SAMPLES = 20000;
const CHART_PAD = { top: 18, right: 54, bottom: 30, left: 58 };
const MIN_ZOOM_SPAN = 5;      // metres; narrower drag-selections are ignored

/**
 * Bilinear elevation lookup over the packed heightmap.
 *
 * Returns null where the nearest cell is nodata, so profiles break across the
 * gaps in the DEM's footprint instead of inventing ground.
 */
export function createSampler(rgba, meta) {
  const { width, height, cellSizeX, cellSizeY, widthMeters, heightMeters, zMin } = meta;
  const zRange = meta.zMax - zMin;

  const read = (col, row) => {
    const at = (row * width + col) * 4;
    if (rgba[at + 3] < 128) return null;
    return zMin + ((rgba[at] * 256 + rgba[at + 1]) / 65535) * zRange;
  };

  return function sample(x, z) {
    const fc = (x + widthMeters / 2) / cellSizeX - 0.5;
    const fr = (z + heightMeters / 2) / cellSizeY - 0.5;
    if (fc < -0.5 || fr < -0.5 || fc > width - 0.5 || fr > height - 0.5) return null;

    const c0 = Math.max(0, Math.min(width - 1, Math.floor(fc)));
    const r0 = Math.max(0, Math.min(height - 1, Math.floor(fr)));
    const c1 = Math.min(width - 1, c0 + 1);
    const r1 = Math.min(height - 1, r0 + 1);

    const centre = read(Math.round(fc), Math.round(fr));
    if (centre === null) return null;

    const tx = Math.max(0, Math.min(1, fc - c0));
    const ty = Math.max(0, Math.min(1, fr - r0));
    // Corners that fall in nodata borrow the centre value: the profile stays
    // continuous right up to the edge of the footprint.
    const a = read(c0, r0) ?? centre;
    const b = read(c1, r0) ?? centre;
    const c = read(c0, r1) ?? centre;
    const d = read(c1, r1) ?? centre;
    return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
  };
}

function formatDistance(metres) {
  return metres >= 1000 ? `${(metres / 1000).toFixed(2)} km` : `${metres.toFixed(0)} m`;
}

function niceStep(span, target) {
  const raw = span / target;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  for (const factor of [1, 2, 2.5, 5, 10]) {
    if (raw <= magnitude * factor) return magnitude * factor;
  }
  return magnitude * 10;
}

export function createProfileTool(ctx) {
  const {
    renderer, overlays, meta, sampler, zMid, els,
    getMode, setMode, getCamera, getControls,
  } = ctx;

  const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const raycaster = new THREE.Raycaster();
  const hit = new THREE.Vector3();

  let points = [];          // committed vertices, local metres {x, z}
  let preview = null;       // cursor position while drawing
  let drawing = false;
  let samples = [];         // {distance, elevation|null, x, z}
  let hoverIndex = -1;
  let pointerDown = null;
  let dragAnchor = null;    // where a drag-to-draw gesture started
  let dragging = false;
  let sampleSpacing = 0;    // metres actually achieved between samples
  let zoom = null;          // {from, to} in metres along the section
  let selection = null;     // drag-select in progress on the chart

  /** Vertices that are settled — a drag's anchor counts, the moving end does not. */
  function committed() {
    return dragging && dragAnchor ? [dragAnchor] : points;
  }

  /** Everything to draw right now, including the point under the cursor. */
  function currentPath() {
    if (dragging && dragAnchor) return preview ? [dragAnchor, preview] : [dragAnchor];
    return preview ? [...points, preview] : points;
  }

  // --- scene geometry ---------------------------------------------------
  const group = new THREE.Group();
  group.visible = false;
  overlays.add(group);

  // A plain white line disappears against the blown-out sunlit slopes, so the
  // section is drawn as a bright core over a dark casing — legible over
  // anything the hillshade or the tint puts underneath it.
  const sectionCasing = new Line2(new LineGeometry(), new LineMaterial({
    color: 0x000000,
    linewidth: 5,
    transparent: true,
    opacity: 0.55,
    depthTest: false,
    depthWrite: false,
  }));
  sectionCasing.renderOrder = 5;
  sectionCasing.frustumCulled = false;
  group.add(sectionCasing);

  const sectionLine = new Line2(new LineGeometry(), new LineMaterial({
    color: SECTION_COLOR,
    linewidth: 2,
    dashed: true,
    dashSize: 12,
    gapSize: 8,
    depthTest: false,
    depthWrite: false,
  }));
  sectionLine.renderOrder = 6;
  sectionLine.frustumCulled = false;
  group.add(sectionLine);

  const nodeGeometry = new THREE.SphereGeometry(1, 12, 8);
  const nodeMaterial = new THREE.MeshBasicMaterial({
    color: SECTION_COLOR, depthTest: false, depthWrite: false,
  });
  const nodes = new THREE.Group();
  nodes.renderOrder = 7;
  group.add(nodes);

  const marker = new THREE.Mesh(nodeGeometry, new THREE.MeshBasicMaterial({
    color: 0xffd23d, depthTest: false, depthWrite: false,
  }));
  marker.renderOrder = 8;
  marker.visible = false;
  group.add(marker);

  function surfaceY(x, z) {
    const elevation = sampler(x, z);
    return (elevation === null ? zMid : elevation) - zMid + 3;
  }

  function nodeScale() {
    // The overlay group is squashed flat on the 2D map; undo that for the dots
    // so they stay round, and size them against the current zoom.
    const metresPerPixel = ctx.metersPerPixel();
    const radius = Math.max(1.5, metresPerPixel * 4);
    return new THREE.Vector3(radius, radius / Math.max(overlays.scale.y, 1e-6), radius);
  }

  function refreshSceneLine() {
    const path = currentPath();
    const anchors = committed();
    group.visible = path.length > 0;
    if (path.length < 2) {
      sectionLine.visible = false;
      sectionCasing.visible = false;
    } else {
      const flat = new Float32Array(path.length * 3);
      path.forEach((p, i) => {
        flat[i * 3] = p.x;
        flat[i * 3 + 1] = surfaceY(p.x, p.z);
        flat[i * 3 + 2] = p.z;
      });
      sectionLine.geometry.setPositions(flat);
      sectionLine.computeLineDistances();
      sectionCasing.geometry.setPositions(flat);
      sectionLine.visible = true;
      sectionCasing.visible = true;
    }

    while (nodes.children.length > anchors.length) nodes.remove(nodes.children.at(-1));
    while (nodes.children.length < anchors.length) {
      nodes.add(new THREE.Mesh(nodeGeometry, nodeMaterial));
    }
    const scale = nodeScale();
    anchors.forEach((p, i) => {
      const node = nodes.children[i];
      node.position.set(p.x, surfaceY(p.x, p.z), p.z);
      node.scale.copy(scale);
    });
    if (marker.visible) marker.scale.copy(scale);
  }

  // --- sampling ---------------------------------------------------------
  function resample() {
    const path = currentPath();
    samples = [];
    if (path.length < 2) return;

    let total = 0;
    for (let i = 1; i < path.length; i++) {
      total += Math.hypot(path[i].x - path[i - 1].x, path[i].z - path[i - 1].z);
    }
    if (total <= 0) return;

    const native = Math.min(meta.cellSizeX, meta.cellSizeY);
    const spacing = Math.max(native, total / MAX_SAMPLES);
    const count = Math.max(2, Math.ceil(total / spacing) + 1);
    sampleSpacing = total / (count - 1);

    let segment = 1;
    let walked = 0;                    // distance at the start of `segment`
    let segLength = Math.hypot(path[1].x - path[0].x, path[1].z - path[0].z);

    for (let i = 0; i < count; i++) {
      const distance = Math.min(total, (i / (count - 1)) * total);
      while (distance > walked + segLength && segment < path.length - 1) {
        walked += segLength;
        segment += 1;
        segLength = Math.hypot(
          path[segment].x - path[segment - 1].x,
          path[segment].z - path[segment - 1].z
        );
      }
      const t = segLength > 0 ? (distance - walked) / segLength : 0;
      const a = path[segment - 1];
      const b = path[segment];
      const x = a.x + (b.x - a.x) * t;
      const z = a.z + (b.z - a.z) * t;
      samples.push({ distance, x, z, elevation: sampler(x, z) });
    }
  }

  /** Distance window currently on the chart — the whole section unless zoomed. */
  function visibleRange() {
    if (!samples.length) return { from: 0, to: 0 };
    const full = { from: 0, to: samples.at(-1).distance };
    if (!zoom) return full;
    return {
      from: Math.max(full.from, Math.min(zoom.from, zoom.to)),
      to: Math.min(full.to, Math.max(zoom.from, zoom.to)),
    };
  }

  function visibleSamples() {
    const { from, to } = visibleRange();
    if (!zoom) return samples;
    return samples.filter((s) => s.distance >= from && s.distance <= to);
  }

  function statistics(list = visibleSamples()) {
    const real = list.filter((s) => s.elevation !== null);
    if (real.length < 2) return null;
    let min = Infinity;
    let max = -Infinity;
    let gain = 0;
    let loss = 0;
    let steepest = 0;
    for (let i = 0; i < real.length; i++) {
      const { elevation } = real[i];
      if (elevation < min) min = elevation;
      if (elevation > max) max = elevation;
      if (i > 0) {
        const rise = elevation - real[i - 1].elevation;
        const run = real[i].distance - real[i - 1].distance;
        if (rise > 0) gain += rise; else loss -= rise;
        if (run > 0) steepest = Math.max(steepest, Math.abs(rise / run));
      }
    }
    const from = list[0].distance;
    const length = list.at(-1).distance - from;
    return {
      from,
      length,
      min,
      max,
      relief: max - min,
      net: real.at(-1).elevation - real[0].elevation,
      gain,
      loss,
      steepest,
      average: length > 0 ? (real.at(-1).elevation - real[0].elevation) / length : 0,
      gaps: list.length - real.length,
    };
  }

  // --- chart ------------------------------------------------------------
  const chart = els.profileChart;
  const context = chart.getContext('2d');
  let chartGeometry = null;   // plot box + distance mapping from the last draw
  let verticalExaggeration = 1;

  /** Paint the chart into any 2D context — the panel canvas or an export one. */
  function paintChart(context, cssWidth, cssHeight, { interactive = true } = {}) {
    context.clearRect(0, 0, cssWidth, cssHeight);
    context.fillStyle = '#07090b';
    context.fillRect(0, 0, cssWidth, cssHeight);

    const shown = visibleSamples();
    const stats = statistics(shown);
    if (!stats) {
      context.fillStyle = '#8b949e';
      context.font = '12px ui-monospace, monospace';
      context.textAlign = 'center';
      context.fillText('drag a line across the map, or click point to point',
        cssWidth / 2, cssHeight / 2);
      return;
    }

    const plotLeft = CHART_PAD.left;
    const plotRight = cssWidth - CHART_PAD.right;
    const plotTop = CHART_PAD.top;
    const plotBottom = cssHeight - CHART_PAD.bottom;
    const plotWidth = Math.max(1, plotRight - plotLeft);
    const plotHeight = Math.max(1, plotBottom - plotTop);

    // Pad the elevation range so the trace never sits on the frame.
    const headroom = Math.max(stats.relief * 0.12, 0.3);
    const low = stats.min - headroom;
    const high = stats.max + headroom;
    const spanStart = stats.from;
    const spanLength = Math.max(stats.length, 1e-6);
    const toX = (distance) => plotLeft + ((distance - spanStart) / spanLength) * plotWidth;
    const toY = (elevation) => plotBottom - ((elevation - low) / (high - low)) * plotHeight;
    if (interactive) {
      chartGeometry = { plotLeft, plotRight, plotTop, plotBottom, spanStart, spanLength, toX };
    }

    // Horizontal grid, labelled in feet on the left and metres on the right.
    const feetLow = low / FOOT;
    const feetHigh = high / FOOT;
    const feetStep = niceStep(feetHigh - feetLow, 4);
    context.font = '9px ui-monospace, monospace';
    context.lineWidth = 1;
    for (let f = Math.ceil(feetLow / feetStep) * feetStep; f <= feetHigh; f += feetStep) {
      const y = Math.round(toY(f * FOOT)) + 0.5;
      context.strokeStyle = 'rgba(255,255,255,0.09)';
      context.beginPath();
      context.moveTo(plotLeft, y);
      context.lineTo(plotRight, y);
      context.stroke();
      context.fillStyle = '#8b949e';
      context.textAlign = 'right';
      context.fillText(`${Math.round(f).toLocaleString()}`, plotLeft - 8, y + 3);
      context.textAlign = 'left';
      context.fillText(`${Math.round(f * FOOT)}`, plotRight + 8, y + 3);
    }

    // Vertical grid.
    const distStep = niceStep(spanLength, 6);
    context.textAlign = 'center';
    const firstTick = Math.ceil(spanStart / distStep) * distStep;
    for (let d = firstTick; d <= spanStart + spanLength + 1e-6; d += distStep) {
      const x = Math.round(toX(d)) + 0.5;
      context.strokeStyle = 'rgba(255,255,255,0.07)';
      context.beginPath();
      context.moveTo(x, plotTop);
      context.lineTo(x, plotBottom);
      context.stroke();
      context.fillStyle = '#8b949e';
      context.fillText(`${Math.round(d)}`, x, plotBottom + 14);
    }

    context.fillStyle = '#8b949e';
    context.textAlign = 'left';
    context.fillText('ft', plotLeft - 22, plotTop - 6);
    context.textAlign = 'right';
    context.fillText('m', plotRight + 22, plotTop - 6);
    context.textAlign = 'center';
    context.fillText('distance (m)', (plotLeft + plotRight) / 2, cssHeight - 6);

    // The trace, filled to the base, broken across nodata.
    const runs = [];
    let run = [];
    for (const sample of shown) {
      if (sample.elevation === null) {
        if (run.length > 1) runs.push(run);
        run = [];
      } else {
        run.push(sample);
      }
    }
    if (run.length > 1) runs.push(run);

    for (const stretch of runs) {
      const gradient = context.createLinearGradient(0, plotTop, 0, plotBottom);
      gradient.addColorStop(0, 'rgba(92,225,255,0.30)');
      gradient.addColorStop(1, 'rgba(92,225,255,0.02)');
      context.beginPath();
      context.moveTo(toX(stretch[0].distance), plotBottom);
      for (const sample of stretch) context.lineTo(toX(sample.distance), toY(sample.elevation));
      context.lineTo(toX(stretch.at(-1).distance), plotBottom);
      context.closePath();
      context.fillStyle = gradient;
      context.fill();

      context.beginPath();
      stretch.forEach((sample, i) => {
        const x = toX(sample.distance);
        const y = toY(sample.elevation);
        if (i === 0) context.moveTo(x, y); else context.lineTo(x, y);
      });
      context.strokeStyle = '#5ce1ff';
      // Thinner once there is more than a sample per pixel: a fat stroke over
      // dense data smears the very detail the samples are there to show.
      context.lineWidth = shown.length > plotWidth ? 1 : 1.5;
      context.stroke();
    }

    // Drag-selection band.
    if (interactive && selection) {
      const from = Math.min(selection.from, selection.to);
      const to = Math.max(selection.from, selection.to);
      context.fillStyle = 'rgba(92,225,255,0.14)';
      context.fillRect(toX(from), plotTop, Math.max(1, toX(to) - toX(from)), plotHeight);
      context.strokeStyle = 'rgba(92,225,255,0.6)';
      context.beginPath();
      context.moveTo(toX(from) + 0.5, plotTop);
      context.lineTo(toX(from) + 0.5, plotBottom);
      context.moveTo(toX(to) + 0.5, plotTop);
      context.lineTo(toX(to) + 0.5, plotBottom);
      context.stroke();
    }

    // Frame.
    context.strokeStyle = 'rgba(255,255,255,0.22)';
    context.lineWidth = 1;
    context.strokeRect(plotLeft + 0.5, plotTop + 0.5, plotWidth, plotHeight);

    // Hover crosshair.
    if (interactive && hoverIndex >= 0 && samples[hoverIndex]
        && samples[hoverIndex].elevation !== null) {
      const sample = samples[hoverIndex];
      const x = toX(sample.distance);
      const y = toY(sample.elevation);
      context.strokeStyle = 'rgba(255,210,61,0.65)';
      context.beginPath();
      context.moveTo(x, plotTop);
      context.lineTo(x, plotBottom);
      context.stroke();
      context.fillStyle = '#ffd23d';
      context.beginPath();
      context.arc(x, y, 3, 0, Math.PI * 2);
      context.fill();
    }

    // Endpoint labels — only where the ends are actually in view.
    context.font = '10px ui-sans-serif, system-ui, sans-serif';
    context.fillStyle = '#e9edf2';
    if (!zoom) {
      context.textAlign = 'left';
      context.fillText('A', plotLeft + 3, plotTop + 11);
      context.textAlign = 'right';
      context.fillText('B', plotRight - 3, plotTop + 11);
    }

    // How much the vertical axis is stretched relative to the horizontal one.
    if (interactive) {
      verticalExaggeration = ((high - low) / plotHeight) > 0
        ? (spanLength / plotWidth) / ((high - low) / plotHeight)
        : 1;
    }
  }

  function drawChart() {
    const dpr = Math.min(window.devicePixelRatio, 2);
    const cssWidth = chart.clientWidth || 600;
    const cssHeight = chart.clientHeight || 160;
    if (chart.width !== Math.round(cssWidth * dpr) || chart.height !== Math.round(cssHeight * dpr)) {
      chart.width = Math.round(cssWidth * dpr);
      chart.height = Math.round(cssHeight * dpr);
    }
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    paintChart(context, cssWidth, cssHeight);
  }

  function renderReadout() {
    const stats = statistics();
    if (!stats) {
      els.profileStats.textContent = '';
      els.profileExportPng.disabled = true;
      els.profileExportCsv.disabled = true;
      return;
    }
    els.profileExportPng.disabled = false;
    els.profileExportCsv.disabled = false;

    const hovered = hoverIndex >= 0 ? samples[hoverIndex] : null;
    const parts = [
      `length ${formatDistance(stats.length)}`,
      `min ${(stats.min / FOOT).toFixed(0)} ft`,
      `max ${(stats.max / FOOT).toFixed(0)} ft`,
      `relief ${(stats.relief / FOOT).toFixed(1)} ft`,
      `net ${stats.net >= 0 ? '+' : ''}${(stats.net / FOOT).toFixed(0)} ft`,
      `climb +${(stats.gain / FOOT).toFixed(0)} / −${(stats.loss / FOOT).toFixed(0)} ft`,
      `mean ${(stats.average * 100).toFixed(1)}%`,
      `max ${(stats.steepest * 100).toFixed(0)}%`,
      `· ${sampleSpacing.toFixed(2)} m steps`,
      `v.e. ${verticalExaggeration.toFixed(1)}×`,
    ];
    if (stats.gaps) parts.push(`${stats.gaps} over nodata`);
    if (zoom) parts.push(`zoomed ${stats.from.toFixed(0)}–${(stats.from + stats.length).toFixed(0)} m · double-click to reset`);
    if (hovered && hovered.elevation !== null) {
      parts.unshift(`◆ ${hovered.distance.toFixed(1)} m · ${(hovered.elevation / FOOT).toFixed(1)} ft`);
    }
    els.profileStats.textContent = parts.join('   ');
  }

  function refresh() {
    resample();
    refreshSceneLine();
    drawChart();
    renderReadout();
  }

  // --- pointer handling -------------------------------------------------
  function worldAt(event) {
    const rect = renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1
    );
    raycaster.setFromCamera(ndc, getCamera());
    if (!raycaster.ray.intersectPlane(plane, hit)) return null;
    return { x: hit.x, z: hit.z };
  }

  const DRAG_SLOP = 4; // px of movement before a press counts as a drag

  function onPointerDown(event) {
    if (!drawing || event.button !== 0) return;
    pointerDown = { x: event.clientX, y: event.clientY };
    // Dragging draws a straight section, but only from a clean start: once
    // vertices exist the user is placing them by clicking, and a drag there
    // should be left alone.
    dragAnchor = points.length === 0 ? worldAt(event) : null;
  }

  function onPointerMove(event) {
    if (!drawing) return;
    if (!dragging && pointerDown && dragAnchor) {
      const moved = Math.hypot(event.clientX - pointerDown.x, event.clientY - pointerDown.y);
      if (moved > DRAG_SLOP) dragging = true;
    }
    if (!dragging && points.length === 0) return;
    preview = worldAt(event);
    refresh();
  }

  function onPointerUp(event) {
    if (!drawing || !pointerDown || event.button !== 0) return;
    const moved = Math.hypot(event.clientX - pointerDown.x, event.clientY - pointerDown.y);
    const end = worldAt(event);
    pointerDown = null;

    if (dragging) {
      const anchor = dragAnchor;
      dragging = false;
      dragAnchor = null;
      preview = null;
      if (anchor && end) {
        points = [anchor, end];
        finish();
      } else {
        refresh();
      }
      return;
    }

    dragAnchor = null;
    if (moved > DRAG_SLOP || !end) return;
    points.push(end);
    preview = null;
    refresh();
  }

  function onDoubleClick(event) {
    if (!drawing) return;
    event.preventDefault();
    finish();
  }

  function onKeyDown(event) {
    if (event.key === 'Escape') {
      if (drawing || points.length) clear();
    } else if (event.key === 'Enter' && drawing) {
      finish();
    }
  }

  // --- chart hover and zoom ---------------------------------------------
  /** Distance along the section under a pointer event over the chart. */
  function distanceAt(event) {
    if (!chartGeometry) return null;
    const rect = chart.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const t = (x - chartGeometry.plotLeft)
      / Math.max(1, chartGeometry.plotRight - chartGeometry.plotLeft);
    return chartGeometry.spanStart + Math.max(0, Math.min(1, t)) * chartGeometry.spanLength;
  }

  function nearestSample(distance) {
    if (!samples.length) return -1;
    let best = 0;
    let bestGap = Infinity;
    for (let i = 0; i < samples.length; i++) {
      const gap = Math.abs(samples[i].distance - distance);
      if (gap < bestGap) {
        bestGap = gap;
        best = i;
      }
    }
    return best;
  }

  let chartPointer = null;

  chart.addEventListener('pointerdown', (event) => {
    if (!samples.length) return;
    const distance = distanceAt(event);
    if (distance === null) return;
    chartPointer = { id: event.pointerId, from: distance, moved: false, x: event.clientX };
    chart.setPointerCapture(event.pointerId);
  });

  chart.addEventListener('pointermove', (event) => {
    if (!samples.length) return;
    const distance = distanceAt(event);
    if (distance === null) return;

    if (chartPointer && event.pointerId === chartPointer.id) {
      if (Math.abs(event.clientX - chartPointer.x) > 3) chartPointer.moved = true;
      if (chartPointer.moved) {
        selection = { from: chartPointer.from, to: distance };
        drawChart();
        return;
      }
    }

    hoverIndex = nearestSample(distance);
    const sample = samples[hoverIndex];
    if (sample && sample.elevation !== null) {
      marker.position.set(sample.x, sample.elevation - zMid + 3, sample.z);
      marker.scale.copy(nodeScale());
      marker.visible = true;
    }
    drawChart();
    renderReadout();
  });

  chart.addEventListener('pointerup', (event) => {
    if (!chartPointer || event.pointerId !== chartPointer.id) return;
    const distance = distanceAt(event);
    const dragged = chartPointer.moved;
    const anchor = chartPointer.from;
    chartPointer = null;
    selection = null;
    if (chart.hasPointerCapture(event.pointerId)) chart.releasePointerCapture(event.pointerId);
    if (!dragged || distance === null) {
      drawChart();
      return;
    }
    // Zoom into the dragged span: the y-axis refits to it, which is what
    // actually exposes small elevation changes.
    const from = Math.min(anchor, distance);
    const to = Math.max(anchor, distance);
    if (to - from >= MIN_ZOOM_SPAN) zoom = { from, to };
    refresh();
  });

  chart.addEventListener('dblclick', () => {
    zoom = null;
    refresh();
  });

  chart.addEventListener('pointerleave', () => {
    hoverIndex = -1;
    marker.visible = false;
    drawChart();
    renderReadout();
  });

  // --- lifecycle --------------------------------------------------------
  /** Left-drag has to draw while the tool is armed, so it cannot also pan. */
  function grabDragGesture(grab) {
    const { mapControls } = ctx;
    if (!mapControls) return;
    mapControls.mouseButtons.LEFT = grab ? null : THREE.MOUSE.PAN;
    mapControls.touches.ONE = grab ? null : THREE.TOUCH.PAN;
  }

  function start() {
    // Picking is a ray onto the ground plane, which only lines up with what the
    // user sees when the camera is looking straight down at flat terrain.
    if (getMode() !== '2d') setMode('2d');
    drawing = true;
    points = [];
    preview = null;
    dragAnchor = null;
    dragging = false;
    hoverIndex = -1;
    marker.visible = false;
    els.profilePanel.hidden = false;
    els.body.classList.add('profiling');
    els.profileStart.textContent = 'Finish';
    els.profileHint.textContent = 'drag a line on the map, or click point to point · Enter to finish · Esc to clear';
    renderer.domElement.style.cursor = 'crosshair';
    grabDragGesture(true);
    refresh();
  }

  function finish() {
    drawing = false;
    preview = null;
    pointerDown = null;
    dragAnchor = null;
    dragging = false;
    grabDragGesture(false);
    renderer.domElement.style.cursor = '';
    els.profileStart.textContent = 'Draw section';
    els.profileHint.textContent = points.length > 1
      ? 'hover the chart to read a point · Draw section to start over'
      : 'need at least two points';
    refresh();
  }

  function clear() {
    drawing = false;
    points = [];
    preview = null;
    samples = [];
    hoverIndex = -1;
    marker.visible = false;
    group.visible = false;
    pointerDown = null;
    dragAnchor = null;
    dragging = false;
    grabDragGesture(false);
    renderer.domElement.style.cursor = '';
    els.profilePanel.hidden = true;
    els.body.classList.remove('profiling');
    els.profileStart.textContent = 'Draw section';
    els.profileHint.textContent = '';
    drawChart();
    renderReadout();
  }

  // --- export -----------------------------------------------------------
  function stamp() {
    return new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  }

  function download(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportPng() {
    const stats = statistics();
    if (!stats) return;
    // Re-render at a fixed size with a caption, rather than shipping whatever
    // the on-screen panel happens to be sized to.
    // Wide enough that even a native-resolution profile has more than a pixel
    // per sample, and tall enough for the vertical detail to survive.
    const scale = 2;
    const width = 1400;
    const height = 560;
    const out = document.createElement('canvas');
    out.width = width * scale;
    out.height = height * scale;
    const octx = out.getContext('2d');
    octx.scale(scale, scale);
    octx.fillStyle = '#07090b';
    octx.fillRect(0, 0, width, height);

    octx.save();
    octx.translate(0, 44);
    paintChart(octx, width, height - 74, { interactive: false });
    octx.restore();

    octx.fillStyle = '#e9edf2';
    octx.font = '600 15px ui-sans-serif, system-ui, sans-serif';
    octx.fillText('Quebradillas — terrain cross-section', 20, 26);
    octx.fillStyle = '#8b949e';
    octx.font = '10px ui-monospace, monospace';
    octx.textAlign = 'right';
    octx.fillText(`${meta.source} · ${new Date().toISOString().slice(0, 10)}`, width - 20, 26);
    octx.textAlign = 'left';
    const summary = `length ${formatDistance(stats.length)}   `
      + `min ${(stats.min / FOOT).toFixed(0)} ft   max ${(stats.max / FOOT).toFixed(0)} ft   `
      + `relief ${(stats.relief / FOOT).toFixed(1)} ft   `
      + `net ${stats.net >= 0 ? '+' : ''}${(stats.net / FOOT).toFixed(0)} ft   `
      + `mean slope ${(stats.average * 100).toFixed(1)}%   `
      + `sampled every ${sampleSpacing.toFixed(2)} m`
      + (zoom ? `   ·   ${stats.from.toFixed(0)}–${(stats.from + stats.length).toFixed(0)} m of the section` : '');
    octx.fillText(summary, 20, height - 12);

    out.toBlob((blob) => download(blob, `quebradillas-section-${stamp()}.png`));
  }

  function exportCsv() {
    if (!samples.length) return;
    const exported = visibleSamples();
    const [originX, originY] = meta.originProjected;
    const rows = [
      '# Quebradillas terrain cross-section',
      `# source: ${meta.source}`,
      `# crs: ${(/PROJCS\["([^"]+)"/.exec(meta.crs || '') || [, 'projected'])[1]} (EPSG:6566)`,
      `# generated: ${new Date().toISOString()}`,
      `# sample spacing: ${sampleSpacing.toFixed(3)} m (DEM cell ${meta.cellSizeX} m)`,
      'distance_m,easting_m,northing_m,elevation_m,elevation_ft',
    ];
    for (const sample of exported) {
      const easting = originX + sample.x;
      const northing = originY - sample.z;
      rows.push([
        sample.distance.toFixed(2),
        easting.toFixed(2),
        northing.toFixed(2),
        sample.elevation === null ? '' : sample.elevation.toFixed(3),
        sample.elevation === null ? '' : (sample.elevation / FOOT).toFixed(2),
      ].join(','));
    }
    download(new Blob([rows.join('\n')], { type: 'text/csv' }), `quebradillas-section-${stamp()}.csv`);
  }

  // --- wiring -----------------------------------------------------------
  renderer.domElement.addEventListener('pointerdown', onPointerDown);
  renderer.domElement.addEventListener('pointerup', onPointerUp);
  renderer.domElement.addEventListener('pointermove', onPointerMove);
  renderer.domElement.addEventListener('dblclick', onDoubleClick);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('resize', () => drawChart());
  // The chart box is user-resizable; follow it so the canvas keeps its backing
  // resolution in step with its CSS size.
  if (window.ResizeObserver && els.profileChartWrap) {
    new ResizeObserver(() => drawChart()).observe(els.profileChartWrap);
  }

  els.profileStart.addEventListener('click', () => (drawing ? finish() : start()));
  els.profileClear.addEventListener('click', clear);
  els.profileExportPng.addEventListener('click', exportPng);
  els.profileExportCsv.addEventListener('click', exportCsv);

  drawChart();
  renderReadout();

  return {
    /** Keep node dots round and readable as zoom and view mode change. */
    tick() {
      if (!group.visible) return;
      const scale = nodeScale();
      for (const node of nodes.children) node.scale.copy(scale);
      if (marker.visible) marker.scale.copy(scale);
    },
    isDrawing: () => drawing,
    clear,
    materials: [sectionCasing.material, sectionLine.material],
  };
}
