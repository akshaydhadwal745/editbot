#!/usr/bin/env python3
"""Quality gate: compares an edit against its original and reports artifacts. Exit code 0 = pass, 2 = problems found.
Usage: qc.py original.jpg edited.jpg   (add --strict for tighter limits)"""
import json, sys
import numpy as np
from PIL import Image, ImageOps
from scipy import ndimage as ndi
sys.path.insert(0, __import__('os').path.dirname(__file__))
from grade import luma, skin_mask
from analyze import noise_sigma, sharpness

def load(p, size=None, long=1600):
    im = ImageOps.exif_transpose(Image.open(p)).convert('RGB')
    if size: im = im.resize(size, Image.LANCZOS)
    elif max(im.size) > long: im = im.resize((int(im.width * long / max(im.size)), int(im.height * long / max(im.size))), Image.LANCZOS)
    return np.asarray(im, np.float32) / 255

def hue_sat(c):
    a = c[..., 0] - 0.5 * (c[..., 1] + c[..., 2]); b = 0.8660254 * (c[..., 1] - c[..., 2]); return np.degrees(np.arctan2(b, a)) % 360, np.hypot(a, b)

def check(orig_path, edit_path, strict=False):
    o = load(orig_path); e = load(edit_path, size=(o.shape[1], o.shape[0])); Lo, Le = luma(o), luma(e); iss, info = [], {}
    if not np.isfinite(e).all(): iss.append('NaN/inf pixels')
    # clipping growth
    hc_o, hc_e = (Lo > .985).mean() * 100, (Le > .985).mean() * 100; sc_o, sc_e = (Lo < .015).mean() * 100, (Le < .015).mean() * 100
    info.update(highlights_clipped=[round(hc_o, 2), round(hc_e, 2)], shadows_clipped=[round(sc_o, 2), round(sc_e, 2)])
    if hc_e - hc_o > 1.5: iss.append(f'new blown highlights (+{hc_e - hc_o:.1f}% of pixels)')
    if sc_e - sc_o > 2.5: iss.append(f'new crushed shadows (+{sc_e - sc_o:.1f}% of pixels)')
    # halos / ringing: overshoot beyond the original's local range, concentrated at strong edges
    # halos = local overshoot near strong edges, measured on the high-pass so global brightness/contrast changes don't count
    g = ndi.gaussian_filter(np.hypot(*np.gradient(Lo)), 1.0); edge = g > np.percentile(g, 92)
    hpo, hpe = Lo - ndi.gaussian_filter(Lo, 4), Le - ndi.gaussian_filter(Le, 4)
    near = ndi.binary_dilation(edge, iterations=3); over = (np.abs(hpe) > np.abs(hpo) * 1.5 + 0.035) & near
    halo = over.sum() / max(1, near.sum()); info['halo_ratio'] = round(float(halo), 4)
    if halo > (0.03 if strict else 0.06): iss.append(f'halos/ringing around edges ({halo * 100:.1f}% of edge pixels)')
    # noise & detail
    n_o, n_e = noise_sigma(Lo), noise_sigma(Le); s_o, s_e = sharpness(Lo), sharpness(Le); info.update(noise=[round(n_o, 2), round(n_e, 2)], sharpness=[round(s_o, 1), round(s_e, 1)])
    if n_e > max(n_o * 1.6, n_o + 1.0): iss.append(f'noise amplified ({n_o:.1f} -> {n_e:.1f})')
    if s_e < s_o * 0.72: iss.append(f'detail lost / over-smoothed (sharpness {s_o:.0f} -> {s_e:.0f})')
    if s_e > s_o * 2.1: iss.append(f'over-sharpened (sharpness {s_o:.0f} -> {s_e:.0f})')
    # oversaturation
    ho, so = hue_sat(o); he, se = hue_sat(e); sat_o, sat_e = np.percentile(so, 99), np.percentile(se, 99); info['sat_p99'] = [round(float(sat_o), 3), round(float(sat_e), 3)]
    if (sat_e > 0.35 and sat_e > sat_o * 1.8) or sat_e > 0.75: iss.append(f'oversaturated (p99 chroma {sat_o:.2f} -> {sat_e:.2f})')
    if (np.hypot(0, 0) + (e.max(-1) - e.min(-1) > .92).mean()) > (o.max(-1) - o.min(-1) > .92).mean() + .03: iss.append('many neon / fully saturated pixels')
    # skin hue drift
    sk = skin_mask(o) > 0.5
    if sk.sum() > 2000:
        d = ((he[sk] - ho[sk] + 180) % 360 - 180).mean(); info['skin_hue_shift_deg'] = round(float(d), 1)
        if abs(d) > 7: iss.append(f'skin tones shifted {d:+.0f} degrees')
    # banding: smooth regions turned into few distinct levels
    sm = ndi.gaussian_filter(np.hypot(*np.gradient(Le)), 4) < 0.0015
    if sm.sum() > 20000:
        u = len(np.unique((Le[sm] * 255).round())); u_o = len(np.unique((Lo[sm] * 255).round())); info['smooth_levels'] = [u_o, u]
        if u < 0.5 * u_o and u < 14: iss.append('banding in smooth gradients')
    # mean change sanity
    dm = float(Le.mean() - Lo.mean()); info['mean_luma_change'] = round(dm, 3)
    if abs(dm) > 0.18: iss.append(f'overall brightness changed a lot ({dm:+.2f})')
    return dict(passed=not iss, issues=iss, metrics=info)

if __name__ == '__main__':
    r = check(sys.argv[1], sys.argv[2], strict='--strict' in sys.argv); print(json.dumps(r, indent=1)); sys.exit(0 if r['passed'] else 2)
