#!/usr/bin/env python3
"""Composition tools.
  composition.py straighten in.jpg out.jpg [--degrees D]      auto-detects tilt if --degrees omitted; crops to the largest clean rectangle (no empty corners)
  composition.py crop in.jpg out.jpg --ratio 4:5 [--focus x,y] saliency-aware crop (focus = 0..1 coordinates of the subject, optional)
  composition.py saliency in.jpg                              prints the subject/interest centre as JSON"""
import argparse, json, math, sys
import numpy as np
from PIL import Image, ImageOps
from scipy import ndimage as ndi
sys.path.insert(0, __import__('os').path.dirname(__file__))
from analyze import tilt_degrees
from grade import luma

def _open(p):
    im = Image.open(p); icc = im.info.get('icc_profile'); return ImageOps.exif_transpose(im).convert('RGB'), icc
def _save(im, p, icc):
    if p.lower().endswith('.png'): im.save(p, compress_level=3, **({'icc_profile': icc} if icc else {})); return
    kw = dict(quality=96, subsampling=0)
    if icc: kw['icc_profile'] = icc
    im.save(p, **kw)

def largest_rect(w, h, ang):
    a = abs(ang) % math.pi
    if a > math.pi / 2: a = math.pi - a
    long_, short = (w, h) if w >= h else (h, w); sa, ca = math.sin(a), math.cos(a)
    if short <= 2 * sa * ca * long_ or abs(sa - ca) < 1e-9: x = short / 2; ww, hh = (x / sa, x / ca) if w >= h else (x / ca, x / sa)
    else: cos2 = ca * ca - sa * sa; ww, hh = (w * ca - h * sa) / cos2, (h * ca - w * sa) / cos2
    return ww, hh

def straighten(src, dst, degrees=None):
    im, icc = _open(src)
    if degrees is None:
        small = im.copy(); small.thumbnail((1800, 1800)); t, n = tilt_degrees(luma(np.asarray(small, np.float32) / 255)); degrees = -t if n >= 3 else 0.0
    if abs(degrees) < 0.2 or abs(degrees) > 8: _save(im, dst, icc); return dict(applied=0.0, note='no confident tilt' if degrees is None or abs(degrees) < 0.2 else 'angle out of range, left as is')
    w, h = im.size; rot = im.rotate(degrees, resample=Image.BICUBIC, expand=True)
    ww, hh = largest_rect(w, h, math.radians(degrees)); cx, cy = rot.width / 2, rot.height / 2
    box = (int(cx - ww / 2) + 1, int(cy - hh / 2) + 1, int(cx + ww / 2) - 1, int(cy + hh / 2) - 1); _save(rot.crop(box), dst, icc)
    return dict(applied=round(degrees, 2), size=[box[2] - box[0], box[3] - box[1]])

def saliency_map(im):
    a = np.asarray(im.resize((320, int(320 * im.height / im.width))), np.float32) / 255; L = luma(a)
    sat = (a.max(-1) - a.min(-1)); ctr = ndi.gaussian_filter(np.abs(L - ndi.gaussian_filter(L, 14)), 3)         # local contrast
    h, w = L.shape; y, x = np.mgrid[0:h, 0:w]; centre = np.exp(-(((x / w - .5) / .35) ** 2 + ((y / h - .5) / .4) ** 2))
    s = (ctr / (ctr.max() + 1e-6)) * 0.6 + (ndi.gaussian_filter(sat, 3) / (sat.max() + 1e-6)) * 0.25 + centre * 0.15
    return s / s.sum()

def focus_point(im):
    s = saliency_map(im); h, w = s.shape; y, x = np.mgrid[0:h, 0:w]; return float((s * x).sum() / w), float((s * y).sum() / h)

def crop(src, dst, ratio, focus=None):
    im, icc = _open(src); rw, rh = [float(v) for v in ratio.split(':')]; target = rw / rh; W, H = im.size
    if W / H > target: cw, ch = int(round(H * target)), H
    else: cw, ch = W, int(round(W / target))
    fx, fy = focus if focus else focus_point(im)
    x0 = int(np.clip(fx * W - cw * 0.5, 0, W - cw)); y0 = int(np.clip(fy * H - ch * 0.45, 0, H - ch))
    if not focus:                                                   # nudge toward rule-of-thirds lines when saliency is ambiguous
        for frac in (1 / 3, 2 / 3):
            if cw < W and abs((fx * W - x0) / cw - frac) < 0.07: x0 = int(np.clip(fx * W - cw * frac, 0, W - cw))
    _save(im.crop((x0, y0, x0 + cw, y0 + ch)), dst, icc); return dict(box=[x0, y0, x0 + cw, y0 + ch], focus=[round(fx, 3), round(fy, 3)])

if __name__ == '__main__':
    ap = argparse.ArgumentParser(); ap.add_argument('cmd'); ap.add_argument('src'); ap.add_argument('dst', nargs='?')
    ap.add_argument('--degrees', type=float); ap.add_argument('--ratio'); ap.add_argument('--focus')
    a = ap.parse_args()
    if a.cmd == 'straighten': print(json.dumps(straighten(a.src, a.dst, a.degrees)))
    elif a.cmd == 'crop': print(json.dumps(crop(a.src, a.dst, a.ratio, tuple(float(v) for v in a.focus.split(',')) if a.focus else None)))
    elif a.cmd == 'saliency': im, _ = _open(a.src); print(json.dumps(dict(focus=[round(v, 3) for v in focus_point(im)])))
