#!/usr/bin/env python3
"""Export tools (never degrade the master).
  export.py master in.jpg out.jpg                      full-resolution, JPEG q96 4:4:4, ICC kept, tiny dither to avoid banding
  export.py social in.jpg outdir [--prefix name]       platform sets: 4:5 feed (1080x1350), 1:1 (1080x1080), 9:16 story/reel (1080x1920), 16:9 (1920x1080), with Lanczos downscale + gentle output sharpening
  export.py web in.jpg out.webp [--long 2400]          WebP q90 for websites"""
import argparse, json, os, sys
import numpy as np
from PIL import Image, ImageFilter, ImageOps
sys.path.insert(0, os.path.dirname(__file__))
import composition

SETS = {'feed-4x5': ('4:5', (1080, 1350)), 'square-1x1': ('1:1', (1080, 1080)), 'story-9x16': ('9:16', (1080, 1920)), 'wide-16x9': ('16:9', (1920, 1080))}

def master(src, dst):
    im = Image.open(src); icc = im.info.get('icc_profile'); im = ImageOps.exif_transpose(im).convert('RGB'); a = np.asarray(im, np.float32)
    rng = np.random.default_rng(3); a = a + (rng.random(a.shape[:2] + (1,), dtype=np.float32) - rng.random(a.shape[:2] + (1,), dtype=np.float32)) * 0.7
    kw = dict(quality=96, subsampling=0, optimize=True)
    if icc: kw['icc_profile'] = icc
    Image.fromarray(np.clip(a + 0.5, 0, 255).astype(np.uint8)).save(dst, **kw); return os.path.getsize(dst)

def social(src, outdir, prefix='post'):
    os.makedirs(outdir, exist_ok=True); out = {}
    for name, (ratio, size) in SETS.items():
        tmp = os.path.join(outdir, f'.{name}.tmp.jpg'); composition.crop(src, tmp, ratio)
        im = Image.open(tmp).convert('RGB'); k = max(1.0, im.width / size[0])
        im = im.resize(size, Image.LANCZOS)
        im = im.filter(ImageFilter.UnsharpMask(radius=0.6 + 0.25 * min(k, 4), percent=int(35 + 12 * min(k, 4)), threshold=2))      # output sharpening scaled to the downsize factor
        p = os.path.join(outdir, f'{prefix}-{name}.jpg'); im.save(p, quality=93, subsampling=0, optimize=True); os.remove(tmp); out[name] = [p, os.path.getsize(p)]
    return out

if __name__ == '__main__':
    ap = argparse.ArgumentParser(); ap.add_argument('cmd'); ap.add_argument('src'); ap.add_argument('dst'); ap.add_argument('--prefix', default='post'); ap.add_argument('--long', type=int, default=2400)
    a = ap.parse_args()
    if a.cmd == 'master': print(json.dumps(dict(bytes=master(a.src, a.dst))))
    elif a.cmd == 'social': print(json.dumps(social(a.src, a.dst, a.prefix)))
    elif a.cmd == 'web':
        im = ImageOps.exif_transpose(Image.open(a.src)).convert('RGB'); im.thumbnail((a.long, a.long), Image.LANCZOS); im.save(a.dst, quality=90, method=6); print(json.dumps(dict(bytes=os.path.getsize(a.dst))))
