/**
 * Layered PDF export.
 *
 * Produces a print-ready plan-view map — hillshade + hypsometric tint as a
 * fixed base image — with the parcel boundary, contours and drainage network
 * each embedded as a genuine PDF Optional Content Group (OCG): the same
 * mechanism QGIS/ArcGIS "export with layers" uses, and the one Adobe Acrobat's
 * own Layers panel reads. A client opens the file in Acrobat and checks or
 * unchecks "Drainage network" like any other layer list — nothing about the
 * PDF depends on this site or a live connection once it's downloaded.
 *
 * This only works because the OCG structure is genuinely correct — the flags
 * a PDF renderer needs are the /OCProperties catalog entry (which lists every
 * layer and the default on/off state) and, for each toggleable region of
 * content, a `/OC /MC0 BDC ... EMC` marked-content wrapper naming it. Getting
 * either wrong doesn't error, it just silently produces a PDF where the
 * layers panel either doesn't appear or doesn't do anything — so this was
 * built against an isolated spike, verified structurally with pikepdf and
 * visually (both default state and a toggled state) with an independent PDF
 * engine (PyMuPDF), before ever touching the real app.
 */

import * as THREE from 'three';
import {
  PDFDocument, PDFName, PDFString, PDFOperator, PDFOperatorNames, rgb, StandardFonts,
} from 'pdf-lib';

const PT_PER_IN = 72;
// US Letter landscape. This is a Puerto Rico deployment, but PR is a US
// jurisdiction and every audience named for this tool — government permitting,
// surveyors, engineers — works in Letter, not A4.
const PAGE_W = 11 * PT_PER_IN;
const PAGE_H = 8.5 * PT_PER_IN;
const MARGIN = 0.5 * PT_PER_IN;
const SIDEBAR_W = 2.1 * PT_PER_IN;

function decodeContourTier(buffer, tier, quant) {
  const total = tier.vertexCounts.reduce((sum, n) => sum + n, 0);
  const packed = new Int16Array(buffer, tier.byteOffset, total * 2);
  const lines = [];
  let read = 0;
  for (const count of tier.vertexCounts) {
    const pts = new Array(count);
    for (let i = 0; i < count; i++) {
      pts[i] = [packed[read + i * 2] * quant, packed[read + i * 2 + 1] * quant];
    }
    lines.push(pts);
    read += count * 2;
  }
  return lines;
}

function decodeWaterTier(buffer, tier, quant) {
  const total = tier.vertexCounts.reduce((sum, n) => sum + n, 0);
  const packed = new Int16Array(buffer, tier.byteOffset, total * 3);
  const lines = [];
  let read = 0;
  for (const count of tier.vertexCounts) {
    const pts = new Array(count);
    for (let i = 0; i < count; i++) {
      const base = read + i * 3;
      pts[i] = [packed[base] * quant, packed[base + 1] * quant];
    }
    lines.push(pts);
    read += count * 3;
  }
  return lines;
}

export function createPdfExportTool(ctx) {
  const {
    renderer, scene, mapCamera, terrain, overlays, boundary, contours, water,
    uniforms, footprint, meta, contourIndex, contourBuffer, waterIndex, waterBuffer,
    boundaryData, els, boundaryColor, contourStyle, waterStyle,
  } = ctx;

  /** Render a clean top-down hillshade+tint capture at a fixed high resolution. */
  function captureBaseMap(pixelWidth, pixelHeight) {
    const saved = {
      size: renderer.getSize(new THREE.Vector2()),
      pixelRatio: renderer.getPixelRatio(),
      left: mapCamera.left, right: mapCamera.right, top: mapCamera.top, bottom: mapCamera.bottom,
      zoom: mapCamera.zoom,
      displace: uniforms.uDisplace.value,
      overlaysVisible: overlays.visible,
      terrainVisible: terrain.visible,
      tint: uniforms.uTint.value,
    };

    // A flat orthographic capture regardless of the on-screen mode, framed to
    // the full parcel — a print deliverable that depends on whatever the user
    // happened to be panned/zoomed to when they clicked the button would be a
    // broken deliverable most of the time.
    let halfX = 0;
    let halfZ = 0;
    for (const [x, z] of footprint) {
      halfX = Math.max(halfX, Math.abs(x));
      halfZ = Math.max(halfZ, Math.abs(z));
    }
    halfX *= 1.02;
    halfZ *= 1.02;
    const targetAspect = pixelWidth / pixelHeight;
    let width = halfX;
    let height = width / targetAspect;
    if (height < halfZ) {
      height = halfZ;
      width = height * targetAspect;
    }
    mapCamera.left = -width;
    mapCamera.right = width;
    mapCamera.top = height;
    mapCamera.bottom = -height;
    mapCamera.zoom = 1;
    mapCamera.updateProjectionMatrix();

    uniforms.uDisplace.value = 0;
    overlays.visible = false; // vector layers are drawn into the PDF separately
    terrain.visible = true;
    uniforms.uTint.value = 1; // the deliverable's defined base is hillshade + tint

    const prevRatio = renderer.getPixelRatio();
    renderer.setPixelRatio(1);
    renderer.setSize(pixelWidth, pixelHeight, false);
    renderer.render(scene, mapCamera);
    const dataUrl = renderer.domElement.toDataURL('image/jpeg', 0.92);

    // Restore exactly what the user had on screen.
    renderer.setPixelRatio(prevRatio);
    renderer.setSize(saved.size.x, saved.size.y, false);
    mapCamera.left = saved.left;
    mapCamera.right = saved.right;
    mapCamera.top = saved.top;
    mapCamera.bottom = saved.bottom;
    mapCamera.zoom = saved.zoom;
    mapCamera.updateProjectionMatrix();
    uniforms.uDisplace.value = saved.displace;
    overlays.visible = saved.overlaysVisible;
    terrain.visible = saved.terrainVisible;
    uniforms.uTint.value = saved.tint;
    // No manual re-render needed: the app's own renderer.setAnimationLoop
    // picks up this restored state on the very next frame regardless of
    // which camera (3D perspective or 2D map) is actually active.

    return dataUrl;
  }

  function selectedContourLines() {
    const choice = els.contourDetail.value;
    const wanted = choice === 'auto'
      ? new Set(['major', 'index'])
      : new Set(contourIndex.tiers.filter((t) => t.stepFeet >= parseFloat(choice)).map((t) => t.name));
    const out = [];
    for (const tier of contourIndex.tiers) {
      if (!wanted.has(tier.name)) continue;
      const style = contourStyle[tier.name] || contourStyle.fine;
      const width = tier.name === 'major' ? 1.3 : tier.name === 'index' ? 0.85 : 0.5;
      for (const line of decodeContourTier(contourBuffer, tier, contourIndex.quant)) {
        out.push({ points: line, color: style.color, width });
      }
    }
    return out;
  }

  function selectedWaterLines() {
    const floor = parseFloat(els.waterDetail.value);
    const out = [];
    for (const tier of waterIndex.tiers) {
      if (tier.minAreaMeters2 < floor) continue;
      const style = waterStyle[tier.name] || waterStyle.minor;
      const width = tier.name === 'major' ? 1.6 : tier.name === 'mid' ? 1.0 : 0.6;
      for (const line of decodeWaterTier(waterBuffer, tier, waterIndex.quant)) {
        out.push({ points: line, color: style.color, width });
      }
    }
    return out;
  }

  function boundaryLines() {
    return boundaryData.rings.map((ring) => ring.map(([x, , z]) => [x, z]));
  }

  function hexToRgb01(hex) {
    return rgb(((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255);
  }

  async function build() {
    const pdfDoc = await PDFDocument.create();
    pdfDoc.setTitle(`${meta.source} — terrain & drainage map`);
    pdfDoc.setProducer('LandPlanner');
    pdfDoc.setCreationDate(new Date());
    const page = pdfDoc.addPage([PAGE_W, PAGE_H]);
    const context = pdfDoc.context;
    const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);

    const mapArea = {
      x: MARGIN, y: MARGIN,
      width: PAGE_W - MARGIN * 2 - SIDEBAR_W - 14,
      height: PAGE_H - MARGIN * 2,
    };

    // --- base raster: hillshade + tint, always visible, not an OCG --------
    const basePixelW = 2200;
    const basePixelH = Math.round(basePixelW * (mapArea.height / mapArea.width));
    const baseDataUrl = captureBaseMap(basePixelW, basePixelH);
    const baseImage = await pdfDoc.embedJpg(baseDataUrl);
    page.drawImage(baseImage, {
      x: mapArea.x, y: mapArea.y, width: mapArea.width, height: mapArea.height,
    });
    page.drawRectangle({
      x: mapArea.x, y: mapArea.y, width: mapArea.width, height: mapArea.height,
      borderColor: rgb(0, 0, 0), borderWidth: 0.75, color: undefined,
    });

    // --- local metres -> page points, north-up (matches the on-screen map: +X
    // east, +Z south, so "up" on the page is -Z) --------------------------
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const [x, z] of footprint) {
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
    }
    const padX = (maxX - minX) * 0.02;
    const padZ = (maxZ - minZ) * 0.02;
    minX -= padX; maxX += padX; minZ -= padZ; maxZ += padZ;
    const eastExtent = maxX - minX;
    const northExtent = maxZ - minZ;
    const scale = Math.min(mapArea.width / eastExtent, mapArea.height / northExtent);
    const drawnW = eastExtent * scale;
    const drawnH = northExtent * scale;
    const offX = mapArea.x + (mapArea.width - drawnW) / 2;
    const offY = mapArea.y + (mapArea.height - drawnH) / 2;
    const toPage = (x, z) => [offX + (x - minX) * scale, offY + (maxZ - z) * scale];

    function drawPolyline(points, color, width) {
      for (let i = 0; i < points.length - 1; i++) {
        const [x1, y1] = toPage(points[i][0], points[i][1]);
        const [x2, y2] = toPage(points[i + 1][0], points[i + 1][1]);
        page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness: width, color });
      }
    }

    // --- OCG layers: boundary, contours, drainage --------------------------
    function makeOCG(name) {
      return context.register(context.obj({ Type: 'OCG', Name: PDFString.of(name) }));
    }
    const boundaryRef = makeOCG('Parcel boundary');
    const contoursRef = makeOCG('Contours');
    const waterRef = makeOCG('Drainage network');
    const allRefs = [waterRef, contoursRef, boundaryRef]; // water listed first: the client's primary interest

    const onList = [];
    const offList = [];
    (els.waterOn.checked ? onList : offList).push(waterRef);
    (els.contoursOn.checked ? onList : offList).push(contoursRef);
    (els.boundaryOn.checked ? onList : offList).push(boundaryRef);

    pdfDoc.catalog.set(PDFName.of('OCProperties'), context.obj({
      OCGs: allRefs,
      D: {
        Name: PDFString.of('Layers'), BaseState: 'ON',
        ON: onList, OFF: offList, Order: allRefs, ListMode: 'AllPages',
      },
    }));

    const properties = context.obj({ MC0: waterRef, MC1: contoursRef, MC2: boundaryRef });
    const resources = page.node.Resources();
    resources.set(PDFName.of('Properties'), properties);

    function withLayer(mcName, draw) {
      page.pushOperators(PDFOperator.of(
        PDFOperatorNames.BeginMarkedContentSequence, [PDFName.of('OC'), PDFName.of(mcName)],
      ));
      draw();
      page.pushOperators(PDFOperator.of(PDFOperatorNames.EndMarkedContent));
    }

    withLayer('MC0', () => {
      for (const { points, color, width } of selectedWaterLines()) {
        drawPolyline(points, hexToRgb01(color), width);
      }
    });
    withLayer('MC1', () => {
      for (const { points, color, width } of selectedContourLines()) {
        drawPolyline(points, hexToRgb01(color), width);
      }
    });
    withLayer('MC2', () => {
      for (const ring of boundaryLines()) {
        drawPolyline(ring, hexToRgb01(boundaryColor), 1.6);
      }
    });

    // --- sidebar: title, legend, scale bar, north arrow --------------------
    const sbX = mapArea.x + mapArea.width + 14;
    let cursorY = PAGE_H - MARGIN;

    page.drawText('QUEBRADILLAS', { x: sbX, y: cursorY - 14, size: 15, font: fontBold });
    cursorY -= 32;
    page.drawText('Terrain & drainage', { x: sbX, y: cursorY, size: 10, font, color: rgb(0.4, 0.4, 0.4) });
    cursorY -= 12;
    if (boundaryData.parcelLabel) {
      page.drawText(`Parcel ${boundaryData.parcelLabel}`, { x: sbX, y: cursorY, size: 10, font, color: rgb(0.4, 0.4, 0.4) });
      cursorY -= 12;
    }
    cursorY -= 10;
    page.drawLine({ start: { x: sbX, y: cursorY }, end: { x: PAGE_W - MARGIN, y: cursorY }, thickness: 0.5, color: rgb(0.7, 0.7, 0.7) });
    cursorY -= 20;

    page.drawText('LAYERS', { x: sbX, y: cursorY, size: 9, font: fontBold, color: rgb(0.35, 0.35, 0.35) });
    cursorY -= 16;
    const legendRows = [
      ['Drainage network', waterStyle.major.color, els.waterOn.checked],
      ['Contours', contourStyle.major.color, els.contoursOn.checked],
      ['Parcel boundary', boundaryColor, els.boundaryOn.checked],
    ];
    for (const [label, color, on] of legendRows) {
      page.drawLine({
        start: { x: sbX, y: cursorY + 3 }, end: { x: sbX + 18, y: cursorY + 3 },
        thickness: 2, color: hexToRgb01(color),
      });
      page.drawText(label, { x: sbX + 24, y: cursorY, size: 9.5, font, color: rgb(0.15, 0.15, 0.15) });
      page.drawText(on ? '(shown)' : '(hidden)', {
        x: sbX + 24, y: cursorY - 11, size: 7, font, color: rgb(0.55, 0.55, 0.55),
      });
      cursorY -= 26;
    }
    page.drawText('Layers open in Adobe Acrobat\'s Layers panel', {
      x: sbX, y: cursorY - 2, size: 7.5, font, color: rgb(0.55, 0.55, 0.55),
    });
    page.drawText('(View > Show/Hide > Navigation > Layers).', {
      x: sbX, y: cursorY - 12, size: 7.5, font, color: rgb(0.55, 0.55, 0.55),
    });
    cursorY -= 34;

    {
      // The base map always bakes in hypsometric tint (see captureBaseMap),
      // regardless of the on-screen checkbox, so the ramp legend is always
      // relevant here — it must not be conditioned on els.tintOn.checked.
      page.drawLine({ start: { x: sbX, y: cursorY }, end: { x: PAGE_W - MARGIN, y: cursorY }, thickness: 0.5, color: rgb(0.85, 0.85, 0.85) });
      cursorY -= 20;
      page.drawText('ELEVATION', { x: sbX, y: cursorY, size: 9, font: fontBold, color: rgb(0.35, 0.35, 0.35) });
      cursorY -= 14;
      const barH = 70;
      const barW = 12;
      const stops = ctx.hypsometric;
      for (let i = 0; i < barH; i++) {
        const t = i / (barH - 1);
        let lo = stops[0];
        let hi = stops[stops.length - 1];
        for (let s = 0; s < stops.length - 1; s++) {
          if (t >= stops[s][0] && t <= stops[s + 1][0]) { lo = stops[s]; hi = stops[s + 1]; break; }
        }
        const span = hi[0] - lo[0];
        const local = span > 0 ? (t - lo[0]) / span : 0;
        const c1 = hexColorToRgb(lo[1]);
        const c2 = hexColorToRgb(hi[1]);
        const r = c1[0] + (c2[0] - c1[0]) * local;
        const g = c1[1] + (c2[1] - c1[1]) * local;
        const b = c1[2] + (c2[2] - c1[2]) * local;
        page.drawLine({
          start: { x: sbX, y: cursorY - barH + i }, end: { x: sbX + barW, y: cursorY - barH + i },
          thickness: 1, color: rgb(r, g, b),
        });
      }
      const feet = (m) => Math.round(m / contourIndex.footMeters).toLocaleString();
      page.drawText(`${feet(meta.zMax)} ft`, { x: sbX + barW + 6, y: cursorY - 6, size: 8, font });
      page.drawText(`${feet(meta.zMin)} ft`, { x: sbX + barW + 6, y: cursorY - barH, size: 8, font });
      cursorY -= barH + 20;
    }

    // Scale bar: a round number of metres that fits comfortably in the sidebar.
    const sidebarUsableW = SIDEBAR_W - 20;
    const maxBarMeters = sidebarUsableW / scale;
    const niceSteps = [5, 10, 20, 25, 50, 100, 150, 200, 250, 500, 1000];
    const barMeters = niceSteps.filter((v) => v <= maxBarMeters).pop() || niceSteps[0];
    const barPt = barMeters * scale;
    page.drawLine({ start: { x: sbX, y: cursorY }, end: { x: sbX + barPt, y: cursorY }, thickness: 1.5, color: rgb(0, 0, 0) });
    page.drawLine({ start: { x: sbX, y: cursorY }, end: { x: sbX, y: cursorY + 4 }, thickness: 1.5, color: rgb(0, 0, 0) });
    page.drawLine({ start: { x: sbX + barPt, y: cursorY }, end: { x: sbX + barPt, y: cursorY + 4 }, thickness: 1.5, color: rgb(0, 0, 0) });
    page.drawText(`0`, { x: sbX - 2, y: cursorY + 7, size: 7, font });
    page.drawText(`${barMeters} m`, { x: sbX + barPt - 10, y: cursorY + 7, size: 7, font });
    cursorY -= 30;

    // North arrow.
    const naX = sbX + 10;
    const naY = cursorY - 20;
    page.drawLine({ start: { x: naX, y: naY }, end: { x: naX, y: naY + 26 }, thickness: 1.2, color: rgb(0, 0, 0) });
    page.drawLine({ start: { x: naX, y: naY + 26 }, end: { x: naX - 5, y: naY + 16 }, thickness: 1.2, color: rgb(0, 0, 0) });
    page.drawLine({ start: { x: naX, y: naY + 26 }, end: { x: naX + 5, y: naY + 16 }, thickness: 1.2, color: rgb(0, 0, 0) });
    page.drawText('N', { x: naX - 3, y: naY - 12, size: 9, font: fontBold });

    // Footer: source + generation date, printed small under the map.
    const crsMatch = /PROJCS\["([^"]+)"/.exec(meta.crs || '');
    const footer = `${meta.source} · ${crsMatch ? crsMatch[1] : 'projected'} · generated ${new Date().toISOString().slice(0, 10)}`;
    page.drawText(footer, { x: mapArea.x, y: mapArea.y - 14, size: 7.5, font, color: rgb(0.5, 0.5, 0.5) });

    return pdfDoc.save();
  }

  function hexColorToRgb(hexString) {
    const n = parseInt(hexString.replace('#', ''), 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }

  async function exportPdf(button) {
    const original = button.textContent;
    button.disabled = true;
    button.textContent = 'Building PDF…';
    try {
      const bytes = await build();
      const blob = new Blob([bytes], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      a.download = `quebradillas-${stamp}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } finally {
      button.disabled = false;
      button.textContent = original;
    }
  }

  return { exportPdf };
}
