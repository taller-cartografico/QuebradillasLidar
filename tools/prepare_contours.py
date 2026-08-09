#!/usr/bin/env python3
"""Generate 1-foot contour lines from the source GeoTIFF DEM.

Outputs (into ./data):
  contours.bin   Int16 x/z pairs in the viewer's local metre grid, quantised.
                 Polylines are stored back to back, grouped by tier.
  contours.json  the index: quantisation scale, and for each tier the elevation
                 (in whole feet) and vertex count of every polyline.

Contours are cut at whole-foot elevations. They are split into three tiers so
the viewer can thin them out when zoomed out — at full extent a 1 ft interval
puts lines a fraction of a pixel apart and reads as solid ink:

  fine    every 1 ft that is not a multiple of 10
  index   every 10 ft that is not a multiple of 50
  major   every 50 ft

The DEM is smoothed before contouring. Raw 0.5 m LiDAR against a 0.3 m contour
interval produces lines that chase sensor noise rather than landform.

Usage:  python3 tools/prepare_contours.py [--interval-ft 1] [--sigma 1.5] ...
"""

from __future__ import annotations

import argparse
import json
import os
import struct

import contourpy
import numpy as np
import rasterio
from scipy.ndimage import gaussian_filter
from shapely.geometry import LineString

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TIF = os.path.join(ROOT, "DDEM.tif")
OUT_DIR = os.path.join(ROOT, "data")

FOOT = 0.3048
# Int16 quantisation step in metres. The grid is metres across a ~1.5 km tile,
# so 5 cm keeps every coordinate inside Int16 with room to spare.
QUANT = 0.05

TIERS = (
    ("major", 50),
    ("index", 10),
    ("fine", 1),
)


def smooth_masked(z: np.ndarray, valid: np.ndarray, sigma: float) -> np.ndarray:
    """Gaussian blur that ignores nodata instead of bleeding zeros into it."""
    filled = np.where(valid, z, 0.0).astype(np.float64)
    weight = valid.astype(np.float64)
    num = gaussian_filter(filled, sigma, mode="nearest")
    den = gaussian_filter(weight, sigma, mode="nearest")
    with np.errstate(invalid="ignore", divide="ignore"):
        out = np.where(den > 1e-6, num / den, np.nan)
    return np.where(valid, out, np.nan)


def tier_of(level_ft: int) -> str:
    for name, step in TIERS:
        if level_ft % step == 0:
            return name
    return "fine"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--interval-ft", type=float, default=1.0,
                        help="contour interval in feet (default: 1)")
    parser.add_argument("--stride", type=int, default=2,
                        help="subsample the DEM by this factor before contouring (default: 2)")
    parser.add_argument("--sigma", type=float, default=1.5,
                        help="gaussian smoothing sigma, in subsampled cells (default: 1.5)")
    parser.add_argument("--simplify", type=float, default=0.4,
                        help="Douglas-Peucker tolerance in metres (default: 0.4)")
    args = parser.parse_args()

    os.makedirs(OUT_DIR, exist_ok=True)

    with rasterio.open(TIF) as ds:
        band = ds.read(1)
        nodata = ds.nodata
        bounds = ds.bounds
        cell_x, cell_y = ds.res
        crs_name = ds.crs.to_wkt()

    valid = np.isfinite(band)
    if nodata is not None:
        valid &= band != nodata

    grid = smooth_masked(band, valid, args.sigma * args.stride)[:: args.stride, :: args.stride]
    step_x = cell_x * args.stride
    step_y = cell_y * args.stride
    centre_x = (bounds.left + bounds.right) / 2.0
    centre_y = (bounds.top + bounds.bottom) / 2.0

    z_min = float(np.nanmin(grid))
    z_max = float(np.nanmax(grid))
    first = int(np.ceil(z_min / FOOT / args.interval_ft))
    last = int(np.floor(z_max / FOOT / args.interval_ft))
    levels_ft = [round(k * args.interval_ft, 6) for k in range(first, last + 1)]

    generator = contourpy.contour_generator(
        z=np.ma.masked_invalid(grid),
        name="serial",
        line_type=contourpy.LineType.ChunkCombinedOffset,
        corner_mask=True,
    )

    buckets = {name: [] for name, _ in TIERS}
    raw_vertices = 0

    for level_ft in levels_ft:
        points, offsets = generator.lines(level_ft * FOOT)
        if points[0] is None:
            continue
        xy, ends = points[0], offsets[0]
        for i in range(len(ends) - 1):
            piece = xy[ends[i]:ends[i + 1]]
            if len(piece) < 2:
                continue
            raw_vertices += len(piece)

            # contourpy works in fractional grid indices; move to local metres
            # (+X east, +Z south, origin at the raster centre).
            local_x = bounds.left + (piece[:, 0] * args.stride + 0.5) * cell_x - centre_x
            local_z = -(bounds.top - (piece[:, 1] * args.stride + 0.5) * cell_y - centre_y)
            line = np.column_stack([local_x, local_z])

            if args.simplify > 0:
                line = np.asarray(
                    LineString(line).simplify(args.simplify, preserve_topology=False).coords
                )
            if len(line) < 2:
                continue
            buckets[tier_of(int(round(level_ft)))].append((level_ft, line))

    payload = bytearray()
    tiers_meta = []
    kept_vertices = 0

    for name, step in TIERS:
        entries = buckets[name]
        byte_offset = len(payload)
        elevations = []
        counts = []
        for level_ft, line in entries:
            quantised = np.rint(line / QUANT).astype(np.int16)
            payload.extend(struct.pack(f"<{quantised.size}h", *quantised.ravel()))
            elevations.append(level_ft)
            counts.append(len(line))
            kept_vertices += len(line)
        tiers_meta.append({
            "name": name,
            "stepFeet": step,
            "byteOffset": byte_offset,
            "polylineCount": len(entries),
            "elevationsFeet": elevations,
            "vertexCounts": counts,
        })

    with open(os.path.join(OUT_DIR, "contours.bin"), "wb") as fh:
        fh.write(payload)

    index = {
        "source": os.path.basename(TIF),
        "crs": crs_name,
        "originProjected": [centre_x, centre_y],
        "intervalFeet": args.interval_ft,
        "footMeters": FOOT,
        "quant": QUANT,
        "gridStride": args.stride,
        "gridCellMeters": [step_x, step_y],
        "smoothingSigmaMeters": args.sigma * args.stride * cell_x,
        "simplifyMeters": args.simplify,
        "levelRangeFeet": [levels_ft[0], levels_ft[-1]] if levels_ft else [],
        "levelCount": len(levels_ft),
        "vertexCount": kept_vertices,
        "tiers": tiers_meta,
    }
    with open(os.path.join(OUT_DIR, "contours.json"), "w") as fh:
        json.dump(index, fh)

    bin_mb = len(payload) / 1e6
    json_kb = os.path.getsize(os.path.join(OUT_DIR, "contours.json")) / 1e3
    print(f"levels        {len(levels_ft)} @ {args.interval_ft} ft "
          f"({levels_ft[0]:.0f} – {levels_ft[-1]:.0f} ft)")
    for tier in tiers_meta:
        print(f"  {tier['name']:<6} every {tier['stepFeet']:>2} ft   "
              f"{tier['polylineCount']:>6} lines  {sum(tier['vertexCounts']):>8,} verts")
    print(f"vertices      {kept_vertices:,} kept of {raw_vertices:,} "
          f"({100 * kept_vertices / max(raw_vertices, 1):.1f}%, "
          f"{args.simplify} m tolerance)")
    print(f"contours.bin  {bin_mb:.2f} MB   contours.json {json_kb:.0f} KB")


if __name__ == "__main__":
    main()
