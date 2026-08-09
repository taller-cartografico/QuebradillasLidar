#!/usr/bin/env python3
"""Resample the DSM onto the DTM's exact grid.

That is the whole trick: once the surface model sits on the same origin, cell
size and dimensions as terrain.png, it can be swapped in as an alternative
height texture at render time without touching the mesh, the UV mapping, the
draped overlays, or the camera framing — all of which are built once, in the
DTM's coordinate frame.

Outputs (into ./data):
  surface.png   Same RGBA packed-elevation encoding as terrain.png (16-bit
                elevation across R/G, validity mask in A), but for the digital
                surface model — first-return: canopy, roofs, structures —
                instead of the bare-earth DTM.
  surface.json  zMin/zMax/validFraction for surface.png. Grid parameters are
                not repeated: it shares terrain.json's exactly.

Usage:  python3 tools/prepare_surface.py
"""

from __future__ import annotations

import json
import os

import numpy as np
import rasterio
from PIL import Image
from rasterio.warp import Resampling, reproject

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DTM = os.path.join(ROOT, "DDEM.tif")
DSM = os.path.join(ROOT, "DSM_Quebradillas.tif")
OUT_DIR = os.path.join(ROOT, "data")


def fill_nodata(z: np.ndarray, valid: np.ndarray, passes: int = 12) -> np.ndarray:
    """Grow valid values into the nodata gaps so the mesh has no spikes.

    Same technique as prepare_data.py's DTM version, for the same reason:
    fragments over nodata are discarded by the shader, but the vertices still
    exist, so a masked cell left at elevation 0 turns every triangle on the
    data/nodata boundary into a near-vertical wall down to the baseline — a
    skirt hanging off every edge of the surveyed footprint. Filling with a
    plausible neighbour elevation instead removes the cliff.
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


def main() -> None:
    os.makedirs(OUT_DIR, exist_ok=True)

    with rasterio.open(DTM) as ref:
        dst_transform = ref.transform
        dst_crs = ref.crs
        dst_shape = (ref.height, ref.width)

    with rasterio.open(DSM) as src:
        src_band = src.read(1)
        src_nodata = src.nodata

        # The DSM's tags name a compound CRS (horizontal + PRVD02/Geoid18
        # vertical); the DTM's tags carry only the horizontal component. The
        # two agree exactly on the horizontal projection (Lambert Conformal
        # Conic, EPSG:6566, identical parameters), so this is a pure resample
        # against a different grid, not a real reprojection. Passing the
        # DTM's own CRS as both src and dst sidesteps PROJ attempting any
        # vertical-datum handling for the compound source CRS.
        dst = np.full(dst_shape, np.nan, dtype=np.float32)
        reproject(
            source=src_band,
            destination=dst,
            src_transform=src.transform,
            src_crs=dst_crs,
            dst_transform=dst_transform,
            dst_crs=dst_crs,
            src_nodata=src_nodata,
            dst_nodata=np.nan,
            resampling=Resampling.bilinear,
        )

    valid = np.isfinite(dst)
    if not valid.any():
        raise SystemExit("DSM has no overlap with the DTM's grid")

    z_min = float(dst[valid].min())
    z_max = float(dst[valid].max())
    z_range = max(z_max - z_min, 1e-6)

    filled = fill_nodata(dst, valid)
    normalised = np.clip((filled - z_min) / z_range * 65535.0, 0, 65535)
    quantised = np.rint(normalised).astype(np.uint16)

    rgba = np.zeros(dst.shape + (4,), dtype=np.uint8)
    rgba[..., 0] = (quantised >> 8).astype(np.uint8)
    rgba[..., 1] = (quantised & 0xFF).astype(np.uint8)
    rgba[..., 3] = np.where(valid, 255, 0).astype(np.uint8)
    Image.fromarray(rgba, mode="RGBA").save(
        os.path.join(OUT_DIR, "surface.png"), optimize=True
    )

    meta = {
        "label": "DSM — first-return surface (canopy, roofs, structures)",
        "source": os.path.basename(DSM),
        "sharesGridWith": "terrain.json",
        "zMin": z_min,
        "zMax": z_max,
        "validFraction": float(valid.mean()),
    }
    with open(os.path.join(OUT_DIR, "surface.json"), "w") as fh:
        json.dump(meta, fh, indent=2)

    png_mb = os.path.getsize(os.path.join(OUT_DIR, "surface.png")) / 1e6
    print(f"surface.png   {dst.shape[1]} x {dst.shape[0]}  ({png_mb:.1f} MB)")
    print(f"elevation     {z_min:.2f} .. {z_max:.2f} m  "
          f"({valid.mean() * 100:.1f}% valid on the DTM's grid)")


if __name__ == "__main__":
    main()
