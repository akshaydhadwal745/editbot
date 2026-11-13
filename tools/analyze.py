#!/usr/bin/env python3
"""Objective image analysis so edits are planned from measurements, not guesses.
Usage: analyze.py image.jpg  -> JSON (exposure, clipping, colour cast, noise, sharpness, tilt, skin share, suggested fixes)."""
import json, sys
import numpy as np
from PIL import Image, ImageOps
from scipy import ndimage as ndi
sys.path.insert(0, __import__('os').path.dirname(__file__))
from grade import luma, s2l, skin_mask

def load(path, long=1800):
    im = ImageOps.exif_transpose(Image.open(path)).convert('RGB'); w, h = im.size
    if max(w, h) > long: im = im.resize((int(w * long / max(w, h)), int(h * long / max(w, h))), Image.LANCZOS)
    return np.asarray(im, np.float32) / 255, (w, h)

def noise_sigma(L):            # robust: MAD of the high-pass in the flattest 30% of the frame, in 0-255 levels
    hp = L - ndi.gaussian_filter(L, 1.5); g = ndi.gaussian_filter(np.hypot(*np.gradient(ndi.gaussian_filter(L, 1.2))), 3)
    flat = g <= np.percentile(g, 30); return float(1.4826 * np.median(np.abs(hp[flat] - np.median(hp[flat]))) * 255)

def sharpness(L):              # 90th percentile of local gradient energy: how crisp the crispest areas are
    g = np.hypot(*np.gradient(ndi.gaussian_filter(L, 0.6))); return float(np.percentile(g, 97) * 255)

def tilt_degrees(L):
    from skimage.feature import canny; from skimage.transform import hough_line, hough_line_peaks
    s = max(1, int(max(L.shape) / 1000)); sm = L[::s, ::s]; e = canny(sm, sigma=2.0, low_threshold=0.05, high_threshold=0.15)
    ang = np.deg2rad(np.r_[np.linspace(-8, 8, 161), np.linspace(82, 98, 33)])      # near-horizontal and near-vertical only
    h, th, d = hough_line(e, theta=ang); hv, a, _ = hough_line_peaks(h, th, d, num_peaks=8, threshold=0.6 * h.max())
    if len(a) < 3: return 0.0, 0.0
    dev = np.array([np.degrees(t) - (90 if abs(np.degrees(t)) > 45 else 0) for t in a])
    dev = np.array([-x if abs(np.degrees(t)) <= 45 else x for x, t in zip(dev, a)])
    # a genuine tilt = many strong lines agreeing within ~1 degree and a small angle; slopes/ridges give scattered or extreme angles
    keep = dev[np.abs(dev - np.median(dev)) < 1.0]
    if len(keep) < 3 or abs(np.median(keep)) > 5.0 or np.std(keep) > 0.6: return 0.0, 0.0
    return float(np.median(keep)), float(len(keep))

def analyze(path):
    c, (W, H) = load(path); L = luma(s2l(c)); Ls = luma(c)
    p = {k: float(np.percentile(Ls, k)) for k in (1, 5, 25, 50, 75, 95, 99)}
    sat = (c.max(-1) - c.min(-1)) / (c.max(-1) + 1e-3)
    mid = (Ls > 0.25) & (Ls < 0.75) & (sat < 0.25); cast = c[mid].mean(0) if mid.sum() > 500 else c.reshape(-1, 3).mean(0)
    wb_temp = float((cast[0] - cast[2]) * 2); wb_tint = float((cast[1] - 0.5 * (cast[0] + cast[2])) * 4)
    skin = float((skin_mask(c) > 0.5).mean()); noise = noise_sigma(Ls); sharp = sharpness(Ls); tilt, nlines = tilt_degrees(Ls)
    dr = p[99] - p[1]; med = p[50]
    issues, fixes = [], []
    if med < 0.34: issues.append('underexposed'); fixes.append(f'raise exposure by about {np.log2(0.42 / max(med, 0.05)):+.1f} EV (use local lift, protect highlights)')
    if med > 0.62: issues.append('overexposed'); fixes.append(f'lower exposure by about {np.log2(med / 0.5):.1f} EV')
    if (Ls > 0.985).mean() > 0.02: issues.append(f'highlights clipped ({(Ls > 0.985).mean() * 100:.1f}% of pixels)'); fixes.append('recover highlights (local tone), roll off the shoulder')
    if (Ls < 0.015).mean() > 0.04: issues.append(f'shadows crushed ({(Ls < 0.015).mean() * 100:.1f}%)'); fixes.append('lift shadows locally, do not raise global black point')
    if dr < 0.62: issues.append('flat / low contrast'); fixes.append('add a gentle S-curve and local contrast, keep blacks rich')
    wb_note = None
    if abs(wb_temp) > 0.10 or abs(wb_tint) > 0.08:
        wb_note = (f'overall tone is {"cool" if wb_temp < 0 else "warm"}{" / green" if wb_tint > 0.08 else ""} (temp {wb_temp:+.2f}, tint {wb_tint:+.2f}). '
                   'This is only a problem if a known neutral object (white paper, grey card, white shirt) looks tinted. Snow, shade, blue hour, golden hour and neon are mood, not a cast: leave them.')
    if noise > 2.6: issues.append(f'noisy (sigma {noise:.1f})'); fixes.append('denoise chroma first, luma lightly, then re-add fine grain')
    if sharp < 14 and max(W, H) > 1200: issues.append('soft / low micro-contrast'); fixes.append('add edge-aware sharpening (clamped, skin-protected), never global unsharp')
    if abs(tilt) > 0.35 and nlines >= 2: issues.append(f'horizon/verticals tilted {tilt:+.1f} degrees'); fixes.append(f'straighten by {-tilt:+.1f} degrees (tools/composition.py straighten)')
    if sat.mean() > 0.55: issues.append('already very saturated'); fixes.append('do NOT add saturation; use vibrance only if any')
    if skin > 0.03: fixes.append(f'skin present ({skin * 100:.0f}% of frame): protect skin tones, no heavy clarity/sharpen on faces')
    return dict(size=[W, H], luma_percentiles={str(k): round(v, 3) for k, v in p.items()}, dynamic_range=round(dr, 3), mean_saturation=round(float(sat.mean()), 3),
                clip_highlights_pct=round(float((Ls > 0.985).mean() * 100), 2), clip_shadows_pct=round(float((Ls < 0.015).mean() * 100), 2),
                white_balance_cast=dict(temp=round(wb_temp, 3), tint=round(wb_tint, 3)), noise_sigma=round(noise, 2), sharpness=round(sharp, 1),
                white_balance_note=wb_note, tilt_degrees=round(tilt, 2), skin_share_pct=round(skin * 100, 1), issues=issues, suggested_fixes=fixes)

if __name__ == '__main__': print(json.dumps(analyze(sys.argv[1]), indent=1))
