#!/usr/bin/env python3
"""Derive a drainage / runoff network from the DEM by D8 flow routing.

Outputs (into ./data):
  water.bin    Int16 x/z/elevation triples in the viewer's local metre grid,
               quantised. Polylines are stored back to back, grouped by tier.
  water.json   the index: quantisation, and for each tier the vertex count of
               every polyline plus the contributing-area band it represents.

Pipeline (pysheds): smooth the DEM, fill pits, fill depressions, resolve flats,
compute D8 flow direction, then flow accumulation. Cells whose contributing area
clears a threshold form the channel network; that network is traced into
polylines, split at confluences and wherever the flow class changes, and
simplified.

Nodata is written as a deep moat before routing, so water leaving the tile's
irregular footprint drains out instead of ponding against the edge.

Caveat worth remembering when reading the output: accumulation only counts cells
*inside* this tile. The trunk channel's real catchment extends well beyond the
DEM, so its contributing area here is a floor, not the true value.

Usage:  python3 tools/prepare_water.py [--min-area 1000] [--stride 2] ...
"""

from __future__ import annotations

import argparse
import json
import os
import struct

import numpy as np

# pysheds 0.5 still calls np.in1d, which NumPy 2 removed. np.isin is the drop-in
# replacement with the same semantics for that membership test.
if not hasattr(np, "in1d"):
    np.in1d = np.isin

import rasterio  # noqa: E402
from pysheds.grid import Grid  # noqa: E402
from scipy.ndimage import gaussian_filter  # noqa: E402
from shapely.geometry import LineString  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TIF = os.path.join(ROOT, "DDEM.tif")
OUT_DIR = os.path.join(ROOT, "data")

QUANT = 0.05  # Int16 quantisation step, metres

# pysheds' default dirmap is (N, NE, E, SE, S, SW, W, NW).
D8_OFFSETS = {
    64: (-1, 0), 128: (-1, 1), 1: (0, 1), 2: (1, 1),
    4: (1, 0), 8: (1, -1), 16: (0, -1), 32: (-1, -1),
}

# Contributing-area bands in m². Drawn heaviest first in the viewer.
TIERS = (
    ("major", 100_000.0),
    ("mid", 10_000.0),
    ("minor", 1_000.0),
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


def flow_accumulation(dem: np.ndarray, transform, crs, scratch: str):
    """Fill, route and accumulate. Returns (flow direction, accumulation)."""
    profile = {
        "driver": "GTiff", "dtype": "float32", "count": 1, "nodata": -9999.0,
        "width": dem.shape[1], "height": dem.shape[0],
        "transform": transform, "crs": crs,
    }
    with rasterio.open(scratch, "w", **profile) as dst:
        dst.write(dem.astype(np.float32), 1)

    grid = Grid.from_raster(scratch)
    raster = grid.read_raster(scratch)
    raster = grid.fill_pits(raster)
    raster = grid.fill_depressions(raster)
    raster = grid.resolve_flats(raster)
    # accumulation() needs the pysheds Raster (it reads .nodata off it), so keep
    # the wrapper and only drop to plain arrays on the way out.
    direction = grid.flowdir(raster)
    accumulation = grid.accumulation(direction)
    return np.asarray(direction), np.asarray(accumulation)


def receivers(direction: np.ndarray) -> np.ndarray:
    """Flat index of each cell's downstream neighbour, or -1 where it leaves."""
    height, width = direction.shape
    d_row = np.zeros(direction.shape, dtype=np.int32)
    d_col = np.zeros(direction.shape, dtype=np.int32)
    known = np.zeros(direction.shape, dtype=bool)
    for code, (dr, dc) in D8_OFFSETS.items():
        hit = direction == code
        d_row[hit] = dr
        d_col[hit] = dc
        known |= hit

    rows, cols = np.indices(direction.shape)
    target_row = rows + d_row
    target_col = cols + d_col
    inside = (
        known
        & (target_row >= 0) & (target_row < height)
        & (target_col >= 0) & (target_col < width)
    )
    out = np.full(direction.size, -1, dtype=np.int64)
    flat = np.flatnonzero(inside)
    out[flat] = (target_row.ravel()[flat] * width + target_col.ravel()[flat])
    return out


def trace_links(stream: np.ndarray, recv: np.ndarray, klass: np.ndarray):
    """Break the channel network into polylines of uniform flow class.

    Splits happen at confluences and wherever the contributing-area band
    changes, so every polyline carries a single tier. The shared cell is
    repeated in both polylines, which keeps the drawn network continuous.
    """
    downstream_is_stream = (recv >= 0) & stream[np.clip(recv, 0, None)]
    indegree = np.zeros(stream.size, dtype=np.int32)
    feeding = np.flatnonzero(stream & downstream_is_stream)
    np.add.at(indegree, recv[feeding], 1)

    starts = set(np.flatnonzero(stream & (indegree != 1)).tolist())
    for cell in feeding.tolist():
        target = recv[cell]
        if klass[target] != klass[cell]:
            starts.add(int(target))

    links = []
    for start in sorted(starts):
        path = [start]
        current = start
        while True:
            nxt = recv[current]
            if nxt < 0 or not stream[nxt]:
                break
            path.append(int(nxt))
            if indegree[nxt] != 1 or klass[nxt] != klass[current]:
                break
            current = int(nxt)
        if len(path) >= 2:
            links.append((int(klass[start]), path))
    return links


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--min-area", type=float, default=TIERS[-1][1],
                        help="contributing area in m² for a cell to count as channel")
    parser.add_argument("--stride", type=int, default=2,
                        help="subsample the DEM by this factor before routing (default: 2)")
    parser.add_argument("--sigma", type=float, default=1.5,
                        help="gaussian smoothing sigma, in subsampled cells (default: 1.5)")
    parser.add_argument("--simplify", type=float, default=0.6,
                        help="Douglas-Peucker tolerance in metres (default: 0.6)")
    args = parser.parse_args()

    os.makedirs(OUT_DIR, exist_ok=True)

    with rasterio.open(TIF) as ds:
        band = ds.read(1)
        nodata = ds.nodata
        bounds = ds.bounds
        cell_x, cell_y = ds.res
        crs = ds.crs
        transform = ds.transform * ds.transform.scale(args.stride, args.stride)

    valid_full = np.isfinite(band)
    if nodata is not None:
        valid_full &= band != nodata

    surface = smooth_masked(band, valid_full, args.sigma * args.stride)
    surface = surface[:: args.stride, :: args.stride]
    valid = valid_full[:: args.stride, :: args.stride]
    height, width = surface.shape

    step_x = cell_x * args.stride
    step_y = cell_y * args.stride
    cell_area = step_x * step_y
    centre_x = (bounds.left + bounds.right) / 2.0
    centre_y = (bounds.top + bounds.bottom) / 2.0
    z_min = float(np.nanmin(surface))

    # A moat around the footprint: flow reaching the edge leaves the domain
    # rather than pooling against a wall of nodata.
    routed = np.where(valid, surface, z_min - 50.0)

    scratch = os.path.join(OUT_DIR, ".hydro_scratch.tif")
    try:
        direction, accumulation = flow_accumulation(routed, transform, crs, scratch)
    finally:
        if os.path.exists(scratch):
            os.remove(scratch)

    area = accumulation * cell_area
    stream = ((area >= args.min_area) & valid).ravel()

    thresholds = [limit for _, limit in TIERS]  # descending
    klass = np.zeros(area.size, dtype=np.int8)  # 0 = minor, 1 = mid, 2 = major
    flat_area = area.ravel()
    klass[flat_area >= thresholds[1]] = 1
    klass[flat_area >= thresholds[0]] = 2

    recv = receivers(direction)
    links = trace_links(stream, recv, klass)

    tier_names = [name for name, _ in TIERS]
    buckets = {name: [] for name in tier_names}
    raw_vertices = 0

    for tier_index, path in links:
        rows, cols = np.divmod(np.asarray(path), width)
        raw_vertices += len(path)
        local_x = bounds.left + (cols * args.stride + 0.5) * cell_x - centre_x
        local_z = -(bounds.top - (rows * args.stride + 0.5) * cell_y - centre_y)
        elevation = surface[rows, cols]

        line = np.column_stack([local_x, local_z])
        if args.simplify > 0:
            simplified = np.asarray(
                LineString(line).simplify(args.simplify, preserve_topology=False).coords
            )
            # Keep the elevation attached: match simplified vertices back by position.
            lookup = {(round(x, 4), round(z, 4)): e for (x, z), e in zip(line, elevation)}
            kept = [lookup.get((round(x, 4), round(z, 4))) for x, z in simplified]
            if any(e is None for e in kept):
                simplified, kept = line, list(elevation)
            line, elevation = simplified, np.asarray(kept, dtype=float)
        if len(line) < 2:
            continue
        buckets[tier_names[2 - tier_index]].append((line, elevation))

    payload = bytearray()
    tiers_meta = []
    kept_vertices = 0

    for name, limit in TIERS:
        entries = buckets[name]
        byte_offset = len(payload)
        counts = []
        for line, elevation in entries:
            triples = np.empty((len(line), 3), dtype=np.int16)
            triples[:, 0] = np.rint(line[:, 0] / QUANT)
            triples[:, 1] = np.rint(line[:, 1] / QUANT)
            triples[:, 2] = np.rint((elevation - z_min) / QUANT)
            payload.extend(struct.pack(f"<{triples.size}h", *triples.ravel()))
            counts.append(len(line))
            kept_vertices += len(line)
        tiers_meta.append({
            "name": name,
            "minAreaMeters2": limit,
            "byteOffset": byte_offset,
            "polylineCount": len(entries),
            "vertexCounts": counts,
        })

    with open(os.path.join(OUT_DIR, "water.bin"), "wb") as fh:
        fh.write(payload)

    index = {
        "source": os.path.basename(TIF),
        "method": "pysheds D8: fill pits, fill depressions, resolve flats, flowdir, accumulation",
        "originProjected": [centre_x, centre_y],
        "quant": QUANT,
        "elevationBase": z_min,
        "gridStride": args.stride,
        "gridCellMeters": [step_x, step_y],
        "minAreaMeters2": args.min_area,
        "maxAreaMeters2": float(area[valid].max()),
        "smoothingSigmaMeters": args.sigma * args.stride * cell_x,
        "simplifyMeters": args.simplify,
        "vertexCount": kept_vertices,
        "tiers": tiers_meta,
    }
    with open(os.path.join(OUT_DIR, "water.json"), "w") as fh:
        json.dump(index, fh)

    channel_km = stream.sum() * step_x / 1000.0
    print(f"channel cells {int(stream.sum()):,}  (~{channel_km:.1f} km at "
          f"{args.min_area:.0f} m² contributing area)")
    for tier in tiers_meta:
        print(f"  {tier['name']:<6} ≥{tier['minAreaMeters2']:>9,.0f} m²  "
              f"{tier['polylineCount']:>5} lines  {sum(tier['vertexCounts']):>7,} verts")
    print(f"vertices      {kept_vertices:,} kept of {raw_vertices:,} "
          f"({args.simplify} m tolerance)")
    print(f"max catchment {area[valid].max():,.0f} m² inside the tile")
    print(f"water.bin     {len(payload) / 1e6:.2f} MB")


if __name__ == "__main__":
    main()
