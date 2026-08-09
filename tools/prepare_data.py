#!/usr/bin/env python3
"""Turn the source GeoTIFF DEM + parcel GeoJSON into assets the web viewer can load.

Outputs (into ./data):
  terrain.png    RGBA heightmap. R/G hold a 16-bit normalised elevation
                 (big-endian: value = R * 256 + G), B is unused, A is the
                 validity mask (255 = real data, 0 = nodata).
  terrain.json   metadata needed to decode terrain.png (grid size, elevation
                 range, cell size in metres, extent, CRS).
  boundary.json  the GeoJSON boundary reprojected into the DEM's CRS, densified
                 and draped over the terrain, expressed in the viewer's local
                 metre grid.

Usage:  python3 tools/prepare_data.py
"""

from __future__ import annotations

import json
import os
import re

import numpy as np
import rasterio
from PIL import Image
from rasterio.warp import transform as warp_transform

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TIF = os.path.join(ROOT, "DDEM.tif")
GEOJSON = os.path.join(ROOT, "Geojson Finca.geojson")
OUT_DIR = os.path.join(ROOT, "data")

# Metres between draped boundary vertices. Long parcel edges get subdivided so
# the line hugs the terrain instead of cutting through it.
DRAPE_STEP_M = 2.0
# Lift the boundary this far above the surface (metres) to avoid z-fighting.
BOUNDARY_LIFT_M = 0.0


def fill_nodata(z: np.ndarray, valid: np.ndarray, passes: int = 12) -> np.ndarray:
    """Grow valid values into the nodata gaps so the mesh has no spikes.

    Fragments over nodata are discarded by the shader, but the vertices still
    exist, so they need plausible elevations for the surviving edge triangles to
    interpolate against.
    """
    filled = np.where(valid, z, np.nan).astype(np.float64)
    for _ in range(passes):
        holes = np.isnan(filled)
        if not holes.any():
            break
        acc = np.zeros_like(filled)
        cnt = np.zeros_like(filled)
        for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1)):
            shifted = np.full_like(filled, np.nan)
            ys = slice(max(dy, 0), filled.shape[0] + min(dy, 0))
            yd = slice(max(-dy, 0), filled.shape[0] + min(-dy, 0))
            xs = slice(max(dx, 0), filled.shape[1] + min(dx, 0))
            xd = slice(max(-dx, 0), filled.shape[1] + min(-dx, 0))
            shifted[yd, xd] = filled[ys, xs]
            ok = ~np.isnan(shifted)
            acc[ok] += shifted[ok]
            cnt[ok] += 1
        grow = holes & (cnt > 0)
        filled[grow] = acc[grow] / cnt[grow]
    filled[np.isnan(filled)] = float(np.nanmean(filled)) if valid.any() else 0.0
    return filled


def sample_bilinear(z: np.ndarray, valid: np.ndarray, col: np.ndarray, row: np.ndarray) -> np.ndarray:
    """Bilinear sample of the (already gap-filled) grid at float pixel coords."""
    h, w = z.shape
    col = np.clip(col, 0, w - 1.001)
    row = np.clip(row, 0, h - 1.001)
    c0 = np.floor(col).astype(int)
    r0 = np.floor(row).astype(int)
    c1 = np.minimum(c0 + 1, w - 1)
    r1 = np.minimum(r0 + 1, h - 1)
    fc = col - c0
    fr = row - r0
    top = z[r0, c0] * (1 - fc) + z[r0, c1] * fc
    bot = z[r1, c0] * (1 - fc) + z[r1, c1] * fc
    return top * (1 - fr) + bot * fr


def convex_hull(points: np.ndarray) -> np.ndarray:
    """Andrew's monotone chain hull of an (N, 2) array."""
    pts = np.unique(points, axis=0)
    pts = pts[np.lexsort((pts[:, 1], pts[:, 0]))]
    if len(pts) <= 2:
        return pts

    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

    lower = []
    for p in pts:
        while len(lower) >= 2 and cross(lower[-2], lower[-1], p) <= 0:
            lower.pop()
        lower.append(p)
    upper = []
    for p in pts[::-1]:
        while len(upper) >= 2 and cross(upper[-2], upper[-1], p) <= 0:
            upper.pop()
        upper.append(p)
    return np.asarray(lower[:-1] + upper[:-1])


def valid_hull_local(valid: np.ndarray, bounds, cell_x, cell_y, centre_x, centre_y, stride: int = 8):
    """Convex hull of the cells that carry data, in the viewer's local frame.

    The DEM is clipped to an irregular footprint, so the raster's rectangular
    corners are empty. The viewer frames the scene against this hull instead,
    otherwise it pulls the camera back to fit a lot of nothing.
    """
    sub = valid[::stride, ::stride]
    rows, cols = np.nonzero(sub)
    if len(rows) == 0:
        return []
    xs = bounds.left + (cols * stride + 0.5) * cell_x - centre_x
    zs = -(bounds.top - (rows * stride + 0.5) * cell_y - centre_y)
    hull = convex_hull(np.column_stack([xs, zs]))
    return [[round(float(x), 2), round(float(z), 2)] for x, z in hull]


def iter_rings(geometry):
    """Yield every ring (exterior and holes) of a (Multi)Polygon as a coord list."""
    kind = geometry["type"]
    coords = geometry["coordinates"]
    if kind == "Polygon":
        polys = [coords]
    elif kind == "MultiPolygon":
        polys = coords
    else:
        raise ValueError(f"unsupported geometry type: {kind}")
    for poly in polys:
        for ring in poly:
            yield ring


def geojson_source_crs(gj: dict) -> str:
    """The CRS a GeoJSON's coordinates are actually in.

    The 2016 spec fixed coordinates to CRS84 (lon/lat, WGS84) and dropped the
    legacy "crs" member, but data exported from GIS desktops routinely keeps
    writing it in whatever projected CRS the editor was working in — as is the
    case here (EPSG:32161). Trust an explicit "crs" member when present;
    otherwise fall back to the CRS84 the spec mandates.
    """
    crs_member = gj.get("crs")
    if crs_member:
        name = crs_member.get("properties", {}).get("name", "")
        match = re.search(r"EPSG:*:?(\d+)", name, re.IGNORECASE)
        if match:
            return f"EPSG:{match.group(1)}"
    return "EPSG:4326"


def densify(points: np.ndarray, step: float) -> np.ndarray:
    """Insert vertices so no segment is longer than `step` metres."""
    out = [points[0]]
    for a, b in zip(points[:-1], points[1:]):
        dist = float(np.hypot(*(b - a)))
        n = max(1, int(np.ceil(dist / step)))
        for i in range(1, n + 1):
            out.append(a + (b - a) * (i / n))
    return np.asarray(out)


def main() -> None:
    os.makedirs(OUT_DIR, exist_ok=True)

    with rasterio.open(TIF) as ds:
        band = ds.read(1)
        nodata = ds.nodata
        bounds = ds.bounds
        cell_x, cell_y = ds.res
        crs = ds.crs
        crs_name = crs.to_wkt()

    valid = np.isfinite(band)
    if nodata is not None:
        valid &= band != nodata
    if not valid.any():
        raise SystemExit("no valid elevation samples in the DEM")

    z_min = float(band[valid].min())
    z_max = float(band[valid].max())
    z_range = max(z_max - z_min, 1e-6)

    filled = fill_nodata(band, valid)

    # 16-bit normalised elevation split across the R and G channels; A = mask.
    quantised = np.clip(np.rint((filled - z_min) / z_range * 65535.0), 0, 65535).astype(np.uint16)
    rgba = np.zeros(filled.shape + (4,), dtype=np.uint8)
    rgba[..., 0] = (quantised >> 8).astype(np.uint8)
    rgba[..., 1] = (quantised & 0xFF).astype(np.uint8)
    rgba[..., 2] = 0
    rgba[..., 3] = np.where(valid, 255, 0).astype(np.uint8)
    Image.fromarray(rgba, mode="RGBA").save(
        os.path.join(OUT_DIR, "terrain.png"), optimize=True
    )

    height, width = filled.shape
    width_m = width * cell_x
    height_m = height * cell_y
    centre_x = (bounds.left + bounds.right) / 2.0
    centre_y = (bounds.top + bounds.bottom) / 2.0

    meta = {
        "width": width,
        "height": height,
        "cellSizeX": cell_x,
        "cellSizeY": cell_y,
        "widthMeters": width_m,
        "heightMeters": height_m,
        "zMin": z_min,
        "zMax": z_max,
        "validFraction": float(valid.mean()),
        "originProjected": [centre_x, centre_y],
        "bounds": {
            "left": bounds.left,
            "bottom": bounds.bottom,
            "right": bounds.right,
            "top": bounds.top,
        },
        "crs": crs_name,
        "source": os.path.basename(TIF),
        "validHull": valid_hull_local(valid, bounds, cell_x, cell_y, centre_x, centre_y),
    }
    with open(os.path.join(OUT_DIR, "terrain.json"), "w") as fh:
        json.dump(meta, fh, indent=2)

    # --- boundary ---------------------------------------------------------
    with open(GEOJSON) as fh:
        gj = json.load(fh)

    source_crs = geojson_source_crs(gj)
    features = gj["features"] if gj.get("type") == "FeatureCollection" else [gj]

    # A cadastral reference to show in the UI, if the source carries one.
    parcel_label = None
    for feature in features:
        props = feature.get("properties") or {}
        parcel_label = props.get("NUM_CATAST") or props.get("OLDPID")
        if parcel_label:
            break

    rings_out = []
    for feature in features:
        geometry = feature.get("geometry")
        if not geometry:
            continue
        for ring in iter_rings(geometry):
            lon = [pt[0] for pt in ring]
            lat = [pt[1] for pt in ring]
            xs, ys = warp_transform(source_crs, crs, lon, lat)
            pts = np.column_stack([np.asarray(xs), np.asarray(ys)])
            if len(pts) < 2:
                continue
            if not np.allclose(pts[0], pts[-1]):
                pts = np.vstack([pts, pts[0]])
            pts = densify(pts, DRAPE_STEP_M)

            col = (pts[:, 0] - bounds.left) / cell_x - 0.5
            row = (bounds.top - pts[:, 1]) / cell_y - 0.5
            elev = sample_bilinear(filled, valid, col, row) + BOUNDARY_LIFT_M

            # Viewer frame: +X east, +Z south, +Y up, origin at raster centre.
            local = np.column_stack(
                [pts[:, 0] - centre_x, elev, -(pts[:, 1] - centre_y)]
            )
            rings_out.append([[round(v, 3) for v in p] for p in local.tolist()])

    boundary = {
        "source": os.path.basename(GEOJSON),
        "sourceCrs": source_crs,
        "crs": crs_name,
        "originProjected": [centre_x, centre_y],
        "parcelLabel": parcel_label,
        "ringCount": len(rings_out),
        "rings": rings_out,
    }
    with open(os.path.join(OUT_DIR, "boundary.json"), "w") as fh:
        json.dump(boundary, fh)

    png_mb = os.path.getsize(os.path.join(OUT_DIR, "terrain.png")) / 1e6
    print(f"terrain.png   {width} x {height}  ({png_mb:.1f} MB)")
    print(f"elevation     {z_min:.2f} .. {z_max:.2f} m  ({valid.mean() * 100:.1f}% valid)")
    print(f"extent        {width_m:.0f} x {height_m:.0f} m  @ {cell_x} m/px")
    print(f"boundary      source CRS {source_crs} -> {crs.to_string()}")
    print(f"boundary.json {len(rings_out)} ring(s), {sum(len(r) for r in rings_out)} vertices")


if __name__ == "__main__":
    main()
