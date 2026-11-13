#!/usr/bin/env python3
"""Photographic grading engine: float32, tone work in linear light, hue-preserving, edge-aware.
Usage: grade.py in.jpg out.jpg --look cinematic-natural [--strength 0.8] [--set exposure=0.3 grain=0.02 ...]
       grade.py --list-looks | --bake-lut out.cube --look NAME   (colour-only part, for ffmpeg lut3d)"""
import argparse, json, sys
import numpy as np
from PIL import Image, ImageOps
from scipy import ndimage as ndi

# ---------------------------------------------------------------- colour helpers
def s2l(x): x = np.clip(x, 0, None); return np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4).astype(np.float32)
def l2s(x): x = np.clip(x, 0, None); return np.where(x <= 0.0031308, x * 12.92, 1.055 * np.power(x, 1 / 2.4) - 0.055).astype(np.float32)
def luma(c): return (c[..., 0] * 0.2126 + c[..., 1] * 0.7152 + c[..., 2] * 0.0722)
def smooth(e0, e1, x): t = np.clip((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t)
def hue_rgb(h_deg):
    h = (h_deg % 360) / 60.0; x = 1 - abs(h % 2 - 1)
    r, g, b = [(1, x, 0), (x, 1, 0), (0, 1, x), (0, x, 1), (x, 0, 1), (1, 0, x)][int(h) % 6]
    return np.array([r, g, b], np.float32)

def _resize(a, size, mode):
    return np.asarray(Image.fromarray(np.ascontiguousarray(a, np.float32), 'F').resize(size, mode), np.float64)

def guided(I, p, r, eps):
    h, w = I.shape; s = max(1, int(round(max(h, w) / 1400)))
    if s > 1:
        sz = (max(8, w // s), max(8, h // s)); Is, ps = _resize(I, sz, Image.BOX), _resize(p, sz, Image.BOX); rs = max(2, r // s)
    else: Is, ps, rs = I.astype(np.float64), p.astype(np.float64), r
    m = lambda x: ndi.uniform_filter(x, size=2 * rs + 1, mode='reflect')
    mI, mp = m(Is), m(ps); var = np.maximum(m(Is * Is) - mI * mI, 0)
    a = (m(Is * ps) - mI * mp) / (var + eps); b = mp - a * mI; a, b = m(a), m(b)
    if s > 1: a, b = _resize(a, (w, h), Image.BILINEAR), _resize(b, (w, h), Image.BILINEAR)
    return (a * I + b).astype(np.float32)

def skin_mask(c):
    r, g, b = c[..., 0] * 255, c[..., 1] * 255, c[..., 2] * 255
    y = 0.299 * r + 0.587 * g + 0.114 * b; cb = 128 - 0.1687 * r - 0.3313 * g + 0.5 * b; cr = 128 + 0.5 * r - 0.4187 * g - 0.0813 * b
    m = ((cb > 77) & (cb < 127) & (cr > 133) & (cr < 173) & (y > 50)).astype(np.float32)
    return ndi.gaussian_filter(m, max(c.shape[:2]) / 600)

# ---------------------------------------------------------------- operations
def set_white_balance(lin, temp, tint):   # temp>0 warmer, tint>0 magenta
    return lin * np.array([1 + 0.45 * temp, 1 - 0.25 * tint, 1 - 0.45 * temp], np.float32)

def local_tone(lin, shadows, highlights, clarity):
    L = luma(lin) + 1e-5; lg = np.log2(L); r = max(8, int(max(lin.shape[:2]) * 0.02))
    base = guided(lg, lg, r, 0.05); detail = lg - base; mid = np.percentile(base[::8, ::8], 50)
    base2 = base + shadows * 1.6 * smooth(0, 3, mid - base) - highlights * 1.6 * smooth(0, 3, base - mid)
    gain = np.clip(base2 + detail * (1 + clarity) - lg, -3.0, 3.0)
    return np.nan_to_num(lin * np.exp2(gain)[..., None], nan=0.0, posinf=1.0, neginf=0.0)

def rolloff(lin, knee=0.7):  # hue-preserving highlight shoulder
    L = luma(lin) + 1e-6; y = np.where(L < knee, L, knee + (1 - knee) * np.tanh((L - knee) / (1 - knee)))
    return lin * (y / L)[..., None]

def contrast_curve(lin, k):
    L = luma(lin) + 1e-6; x = l2s(L); y = x + k * x * (1 - x) * (2 * x - 1) * 0.9
    return lin * (s2l(np.clip(y, 0, 1)) / L)[..., None]

def saturate(c, amt):
    L = luma(c)[..., None]; return L + (c - L) * (1 + amt)

def vibrance(c, amt, skin):
    sat = np.clip((c.max(-1) - c.min(-1)) / (c.max(-1) + 1e-3), 0, 1); w = ((1 - sat) ** 1.5) * (1 - 0.6 * skin)
    L = luma(c)[..., None]; return L + (c - L) * (1 + amt * w)[..., None]

def cdl(c, slope, offset, power):
    return np.power(np.clip(c * np.array(slope, np.float32) + np.array(offset, np.float32), 0, None), 1 / np.array(power, np.float32))

def split_tone(c, sh, hl, bal=0.0):   # sh/hl = (hue_deg, amount); highlight tint skips already-coloured areas (e.g. blue sky)
    L = luma(c); before = L.copy(); ws = (1 - np.clip(L + bal, 0, 1)) ** 2
    sat0 = (c.max(-1) - c.min(-1)) / (c.max(-1) + 1e-3)
    wh = np.clip(L + bal, 0, 1) ** 2 * (1 - smooth(0.06, 0.22, sat0))
    for (h, a), w in ((sh, ws), (hl, wh)):
        if a: t = hue_rgb(h); c = c + (t - t.mean())[None, None, :] * (a * w)[..., None]
    return c + (before - luma(c))[..., None]

def hsl_adjust(c, ranges):   # (hue_center, width, d_sat, d_lum)
    a = c[..., 0] - 0.5 * (c[..., 1] + c[..., 2]); b = 0.8660254 * (c[..., 1] - c[..., 2])
    hue = np.degrees(np.arctan2(b, a)) % 360; ch = smooth(0.02, 0.15, np.hypot(a, b))
    for h0, wd, ds, dl in ranges:
        w = (np.clip(1 - np.abs((hue - h0 + 180) % 360 - 180) / wd, 0, 1) ** 2 * ch)[..., None]
        L = luma(c)[..., None]; c = (L + (c - L) * (1 + ds * w)) * (1 + dl * w)
    return c

def chroma_nr(c, amt):
    Y = luma(c); r = max(3, int(max(c.shape[:2]) * 0.004)); out = c.copy()
    for i in range(3):
        d = c[..., i] - Y; out[..., i] = Y + (1 - amt) * d + amt * guided(Y, d, r, 1e-3)
    return out

def sharpen(c, amt, thresh=0.012):
    Y = luma(c) + 1e-6; rad = max(0.7, max(c.shape[:2]) / 2600); d = Y - ndi.gaussian_filter(Y, rad)
    mask = smooth(thresh, thresh * 4, ndi.gaussian_filter(np.abs(d), rad * 2)) * (1 - 0.5 * skin_mask(c))
    lo, hi = ndi.minimum_filter(Y, 5), ndi.maximum_filter(Y, 5)
    Y2 = np.clip(Y + amt * d * mask * 2.2, lo - 0.004, hi + 0.004)       # clamped -> no halos
    return c * (Y2 / Y)[..., None]

def grain(c, amt, seed=7):
    h, w = c.shape[:2]; rng = np.random.default_rng(seed); s = max(0.5, max(h, w) / 5200); amt = amt * 0.6
    n = ndi.gaussian_filter(rng.standard_normal((h, w)).astype(np.float32), s); n /= n.std() + 1e-6
    nc = ndi.gaussian_filter(rng.standard_normal((h, w, 3)).astype(np.float32), (s, s, 0)); nc /= nc.std() + 1e-6
    L = luma(c); wgt = (4 * L * (1 - L)) ** 0.7 * 0.9 + 0.1
    return c + ((0.75 * n[..., None] + 0.25 * nc) * (amt * wgt)[..., None])

def halation(lin, amt):
    L = luma(lin); m = smooth(0.9, 1.6, L); glow = ndi.gaussian_filter(lin * m[..., None], (max(lin.shape[:2]) * 0.008,) * 2 + (0,))
    return lin + glow * np.array([1.0, 0.42, 0.22], np.float32) * amt

def vignette(c, amt):
    h, w = c.shape[:2]; y, x = np.mgrid[0:h, 0:w].astype(np.float32); x = (x / w - .5) * 2; y = (y / h - .5) * 2
    return c * (1 - amt * smooth(0.25, 1.5, x * x * 0.8 + y * y * 0.8))[..., None]

# ---------------------------------------------------------------- LUT
def load_cube(p):
    n, rows = None, []
    for ln in open(p):
        t = ln.split()
        if not t or t[0].startswith('#'): continue
        if t[0] == 'LUT_3D_SIZE': n = int(t[1])
        elif len(t) == 3 and t[0][0] in '-0123456789.': rows.append([float(v) for v in t])
    return np.array(rows, np.float32).reshape(n, n, n, 3)            # [b][g][r]

def apply_lut(c, lut, tile=256):
    n = lut.shape[0]; out = np.empty_like(c)
    for y0 in range(0, c.shape[0], tile):
        blk = np.clip(c[y0:y0 + tile], 0, 1) * (n - 1); co = [blk[..., 2], blk[..., 1], blk[..., 0]]
        for ch in range(3): out[y0:y0 + tile, :, ch] = ndi.map_coordinates(lut[..., ch], co, order=1, mode='nearest')
    return out

# ---------------------------------------------------------------- looks (all subtle by design; use --strength to scale)
BASE = dict(exposure=0, temp=0, tint=0, shadows=0, highlights=0, clarity=0, contrast=0, rolloff=0.8, vibrance=0, saturation=0,
            slope=(1, 1, 1), offset=(0, 0, 0), power=(1, 1, 1), tone_sh=(210, 0), tone_hl=(40, 0), tone_bal=0,
            hsl=[], chroma_nr=0.0, sharpen=0.0, grain=0.0, halation=0.0, vignette=0.0)
LOOKS = {
 'clean-commercial': dict(shadows=.25, highlights=.2, clarity=.15, contrast=.25, vibrance=.18, sharpen=.5, chroma_nr=.3),
 'cinematic-natural': dict(shadows=.2, highlights=.3, clarity=.1, contrast=.35, vibrance=.1, tone_sh=(205, .05), tone_hl=(38, .05),
                           hsl=[(35, 40, .1, 0), (200, 45, .1, -.04)], sharpen=.4, grain=.009, halation=.12, vignette=.12, chroma_nr=.25),
 'cinematic-teal-orange': dict(shadows=.2, highlights=.3, contrast=.4, vibrance=.08, tone_sh=(195, .09), tone_hl=(32, .09),
                           hsl=[(30, 40, .08, .02), (195, 50, .12, -.05)], sharpen=.4, grain=.014, halation=.15, vignette=.15, chroma_nr=.25),
 'golden-hour': dict(exposure=.1, temp=.05, shadows=.15, highlights=.35, contrast=.3, vibrance=.12, tone_sh=(215, .04), tone_hl=(36, .14),
                     hsl=[(35, 45, .12, .03), (210, 50, .12, -.03)], sharpen=.4, grain=.008, halation=.18, vignette=.1, chroma_nr=.25),
 'moody-dark': dict(exposure=-.25, shadows=.1, highlights=.4, contrast=.5, saturation=-.1, tone_sh=(210, .06), tone_hl=(35, .04),
                    sharpen=.4, grain=.018, vignette=.22, chroma_nr=.25),
 'matte-lifestyle': dict(shadows=.3, highlights=.25, contrast=.1, offset=(.02, .02, .025), saturation=-.05, vibrance=.1, tone_sh=(200, .04),
                         tone_hl=(45, .05), sharpen=.3, grain=.014, chroma_nr=.3),
 'film-portra': dict(exposure=.1, temp=.06, shadows=.2, highlights=.25, contrast=.2, vibrance=.1, tone_sh=(190, .03), tone_hl=(40, .07),
                     hsl=[(30, 40, .05, .02), (120, 50, -.1, 0)], sharpen=.3, grain=.02, halation=.2, vignette=.08, chroma_nr=.2),
 'bw-filmic': dict(saturation=-1.0, shadows=.2, highlights=.3, clarity=.25, contrast=.5, sharpen=.5, grain=.025, vignette=.15),
}
NO_LUT_KEYS = ('sharpen', 'grain', 'halation', 'vignette', 'chroma_nr', 'clarity')   # spatial ops are skipped when baking a LUT

def grade(rgb, p, lut=None):
    skin = skin_mask(rgb) if (p['vibrance'] or p['sharpen']) else None
    lin = s2l(rgb)
    if p['temp'] or p['tint']: lin = set_white_balance(lin, p['temp'], p['tint'])
    if p['exposure']: lin = lin * np.float32(2 ** p['exposure'])
    if p['shadows'] or p['highlights'] or p['clarity']: lin = local_tone(lin, p['shadows'], p['highlights'], p['clarity'])
    if p['halation']: lin = halation(lin, p['halation'])
    lin = rolloff(lin, p['rolloff'])
    if p['contrast']: lin = contrast_curve(lin, p['contrast'])
    c = l2s(lin)
    if p['chroma_nr']: c = np.clip(chroma_nr(c, p['chroma_nr']), 0, 1)
    if p['slope'] != (1, 1, 1) or p['offset'] != (0, 0, 0) or p['power'] != (1, 1, 1): c = np.clip(cdl(c, p['slope'], p['offset'], p['power']), 0, 1)
    if p['tone_sh'][1] or p['tone_hl'][1]: c = np.clip(split_tone(c, p['tone_sh'], p['tone_hl'], p['tone_bal']), 0, 1)
    if p['hsl']: c = np.clip(hsl_adjust(c, p['hsl']), 0, 1)
    if p['vibrance']: c = np.clip(vibrance(c, p['vibrance'], skin), 0, 1)
    if p['saturation']: c = np.clip(saturate(c, p['saturation']), 0, 1)
    if lut is not None: c = apply_lut(np.clip(c, 0, 1), lut)
    c = np.clip(c, 0, 1)
    if p['sharpen']: c = np.clip(sharpen(c, p['sharpen']), 0, 1)
    if p['vignette']: c = vignette(c, p['vignette'])
    if p['grain']: c = grain(c, p['grain'])
    c = np.nan_to_num(c, nan=0.0, posinf=1.0, neginf=0.0)
    assert np.isfinite(c).all()
    return np.clip(c, 0, 1)

def params_for(look, overrides, strength):
    p = {**BASE, **LOOKS.get(look, {})}; p.update(overrides)
    for k in ('exposure', 'temp', 'tint', 'shadows', 'highlights', 'clarity', 'contrast', 'vibrance', 'saturation', 'chroma_nr', 'sharpen', 'grain', 'halation', 'vignette'):
        p[k] = p[k] * strength if k not in overrides else p[k]      # explicit overrides are not scaled
    for k in ('tone_sh', 'tone_hl'): p[k] = (p[k][0], p[k][1] * strength)
    p['hsl'] = [(h, w, ds * strength, dl * strength) for h, w, ds, dl in p['hsl']]
    return p

def parse_set(items):
    out = {}
    for it in items or []:
        k, v = it.split('=', 1); out[k] = json.loads(v) if v[:1] in '[({-0123456789' else v
        if isinstance(out[k], list) and k in ('slope', 'offset', 'power', 'tone_sh', 'tone_hl'): out[k] = tuple(out[k])
    return out

if __name__ == '__main__':
    ap = argparse.ArgumentParser(); ap.add_argument('src', nargs='?'); ap.add_argument('dst', nargs='?')
    ap.add_argument('--look', default='clean-commercial'); ap.add_argument('--strength', type=float, default=1.0)
    ap.add_argument('--set', nargs='*'); ap.add_argument('--lut'); ap.add_argument('--bake-lut'); ap.add_argument('--list-looks', action='store_true')
    ap.add_argument('--quality', type=int, default=96)
    a = ap.parse_args()
    if a.list_looks: print(json.dumps({k: sorted(v) for k, v in LOOKS.items()}, indent=1)); sys.exit()
    p = params_for(a.look, parse_set(a.set), a.strength)
    if a.bake_lut:
        n = 33; g = np.linspace(0, 1, n, dtype=np.float32); B, G, R = np.meshgrid(g, g, g, indexing='ij')
        grid = np.stack([R, G, B], -1).reshape(n * n, n, 3); q = {**p, **{k: 0 for k in NO_LUT_KEYS}}
        out = grade(grid, q).reshape(n, n, n, 3)
        with open(a.bake_lut, 'w') as f:
            f.write(f'TITLE "{a.look}"\nLUT_3D_SIZE {n}\n'); [f.write('%.6f %.6f %.6f\n' % tuple(v)) for v in out.reshape(-1, 3)]
        print('baked', a.bake_lut); sys.exit()
    im = Image.open(a.src); icc, exif = im.info.get('icc_profile'), im.info.get('exif')
    rgb = np.asarray(ImageOps.exif_transpose(im).convert('RGB'), np.float32) / 255
    out = grade(rgb, p, load_cube(a.lut) if a.lut else None)
    dither = (np.random.default_rng(1).random(out.shape[:2] + (1,), dtype=np.float32) - np.random.default_rng(2).random(out.shape[:2] + (1,), dtype=np.float32)) / 255
    kw = dict(quality=a.quality, subsampling=0)
    if icc: kw['icc_profile'] = icc
    if exif: kw['exif'] = exif
    if a.dst.lower().endswith('.png'): kw = {k: v for k, v in kw.items() if k == 'icc_profile'}; kw['compress_level'] = 3     # lossless intermediates
    Image.fromarray((np.clip(out + dither, 0, 1) * 255 + 0.5).astype(np.uint8)).save(a.dst, **kw)
    print(json.dumps({'look': a.look, 'strength': a.strength, 'params': {k: v for k, v in p.items() if v not in (0, [], (1, 1, 1), (0, 0, 0))}}, default=str))
