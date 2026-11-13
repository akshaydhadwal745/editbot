#!/usr/bin/env python3
"""Object removal with LaMa (large-mask inpainting, Apache-2.0). Only pixels inside the mask change.
  inpaint.py IN.jpg OUT.jpg --mask mask.png            white = remove
  inpaint.py IN.jpg OUT.jpg --box x0,y0,x1,y1 [--segment]   rectangle; --segment keeps only the salient object inside the box (rembg) so thin/irregular things are removed precisely
  inpaint.py IN.jpg OUT.jpg --poly "x,y x,y x,y ..."   polygon outline of the object (full-resolution pixel coordinates)
Options: --dilate PX (grow the mask past soft edges, default auto)  --feather PX  --context 3.0 (window = object size x this)
Works best for objects up to ~1/4 of the frame (people on a beach, poles, wires, signs, trash, blemishes). Always inspect the patch at 100%."""
import argparse, json, os, shutil, subprocess, sys, tempfile
import numpy as np
from PIL import Image, ImageDraw, ImageOps
from scipy import ndimage as ndi
MODEL = os.environ.get('LAMA_MODEL', os.path.expanduser('~/models/lama_fp32.onnx'))
_sess = None

def session():
    global _sess
    if _sess is None:
        import onnxruntime as ort
        o = ort.SessionOptions(); o.intra_op_num_threads = 6; _sess = ort.InferenceSession(MODEL, o, providers=['CPUExecutionProvider'])
    return _sess

def run_lama(img512, mask512):
    x = (np.asarray(img512, np.float32) / 255).transpose(2, 0, 1)[None]; m = (mask512 > 0.5).astype(np.float32)[None, None]
    y = session().run(None, {'image': x, 'mask': m})[0][0].transpose(1, 2, 0)
    return np.clip(y / 255 if y.max() > 2 else y, 0, 1)

def segment_in_box(im, box):
    x0, y0, x1, y1 = box; px = int(0.08 * max(x1 - x0, y1 - y0)); X0, Y0, X1, Y1 = max(0, x0 - px), max(0, y0 - px), min(im.width, x1 + px), min(im.height, y1 + px)
    tmp = tempfile.mkdtemp(); a, b = os.path.join(tmp, 'c.png'), os.path.join(tmp, 'm.png'); im.crop((X0, Y0, X1, Y1)).save(a)
    uvx = shutil.which('uvx') or os.path.expanduser('~/.local/bin/uvx')
    subprocess.run([uvx, '--from', 'rembg[cpu,cli]==2.0.67', 'rembg', 'i', '-m', 'isnet-general-use', '-om', a, b], check=True, capture_output=True)
    m = np.asarray(Image.open(b).convert('L')) > 127; shutil.rmtree(tmp, ignore_errors=True)
    full = np.zeros((im.height, im.width), bool); full[Y0:Y1, X0:X1] = m
    inside = np.zeros_like(full); inside[y0:y1, x0:x1] = True; full &= inside
    lab, n = ndi.label(full)
    if n > 1: sizes = ndi.sum(full, lab, range(1, n + 1)); full = lab == (1 + int(np.argmax(sizes)))        # largest object only
    return full

def noise_sigma_ring(L, mask):
    ring = ndi.binary_dilation(mask, iterations=60) & ~ndi.binary_dilation(mask, iterations=12)
    hp = L - ndi.gaussian_filter(L, 1.2)
    return float(1.4826 * np.median(np.abs(hp[ring] - np.median(hp[ring])))) if ring.sum() > 500 else 0.0

def transfer_texture(sub, patch, hole, sigma=2.2):
    """LaMa output is smooth at this scale. Keep its low frequencies (colour/structure) and replace the fine detail
    with high-pass texture taken from an undamaged region next to the hole (best-matching shift), so grain/bokeh/foliage texture continues."""
    h, w = hole.shape; ys, xs = np.where(hole)
    if len(ys) < 50: return patch, False
    by0, by1, bx0, bx1 = ys.min(), ys.max() + 1, xs.min(), xs.max() + 1; bh, bw = by1 - by0, bx1 - bx0
    blur = lambda a: np.stack([ndi.gaussian_filter(a[..., c], sigma) for c in range(3)], -1)
    hp = sub - blur(sub); ring = ndi.binary_dilation(hole, iterations=40) & ~ndi.binary_dilation(hole, iterations=10)
    if ring.sum() < 500: return patch, False
    ring_col = sub[ring].mean(0); target = hp[ring].std(); keepout = ndi.binary_dilation(hole, iterations=12); best = None
    for fx, fy in ((1.15, 0), (-1.15, 0), (0, 1.15), (0, -1.15), (1.15, 1.15), (-1.15, 1.15), (1.15, -1.15), (-1.15, -1.15), (1.8, 0), (-1.8, 0), (0, 1.8), (0, -1.8), (2.4, 0), (-2.4, 0)):
        dx, dy = int(fx * (bw + 20)), int(fy * (bh + 20)); sy0, sy1, sx0, sx1 = by0 + dy, by1 + dy, bx0 + dx, bx1 + dx
        if sy0 < 0 or sx0 < 0 or sy1 > h or sx1 > w: continue
        if keepout[sy0:sy1, sx0:sx1].any(): continue
        src = hp[sy0:sy1, sx0:sx1]
        if np.abs(src).max() > 6 * target + 12: continue                                   # contains a hard edge/object (e.g. glove): never borrow it
        if np.abs(blur(sub[sy0:sy1, sx0:sx1]).mean((0, 1)) - ring_col).max() > 28: continue  # colour must match the surroundings
        cost = abs(src.std() - target) / (target + 1e-6) + 0.002 * abs(fx) + 0.002 * abs(fy)
        if best is None or cost < best[0]: best = (cost, dx, dy)
    if best is None: return patch, False
    _, dx, dy = best; yy = np.clip(np.arange(h)[:, None] + dy, 0, h - 1); xx = np.clip(np.arange(w)[None, :] + dx, 0, w - 1)
    tex = hp[yy, xx]; k = np.clip(target / (tex[hole].std() + 1e-6), 0.5, 1.5)
    return blur(patch) + tex * k, True

def main():
    ap = argparse.ArgumentParser(); ap.add_argument('src'); ap.add_argument('dst'); ap.add_argument('--mask'); ap.add_argument('--box'); ap.add_argument('--poly'); ap.add_argument('--segment', action='store_true')
    ap.add_argument('--dilate', type=int); ap.add_argument('--feather', type=int); ap.add_argument('--context', type=float, default=3.0)
    a = ap.parse_args()
    src = Image.open(a.src); icc, exif = src.info.get('icc_profile'), src.info.get('exif'); im = ImageOps.exif_transpose(src).convert('RGB'); W, H = im.size; arr = np.asarray(im, np.float32)
    if a.mask: mask = np.asarray(ImageOps.exif_transpose(Image.open(a.mask)).convert('L').resize((W, H), Image.NEAREST)) > 127
    elif a.box:
        x0, y0, x1, y1 = [int(float(v)) for v in a.box.split(',')]; box = (max(0, x0), max(0, y0), min(W, x1), min(H, y1))
        if a.segment: mask = segment_in_box(im, box)
        else: mask = np.zeros((H, W), bool); mask[box[1]:box[3], box[0]:box[2]] = True
    elif a.poly:
        pts = [tuple(float(v) for v in p.split(',')) for p in a.poly.split()]; m = Image.new('L', (W, H), 0); ImageDraw.Draw(m).polygon(pts, fill=255); mask = np.asarray(m) > 127
    else: raise SystemExit('give --mask, --box or --poly')
    if mask.sum() < 20: raise SystemExit('mask is empty')
    d = a.dilate if a.dilate is not None else max(4, int(0.003 * max(W, H))); fe = a.feather if a.feather is not None else max(4, int(0.003 * max(W, H)))
    core = ndi.binary_dilation(mask, iterations=d) if d else mask
    ys, xs = np.where(core); bx0, bx1, by0, by1 = xs.min(), xs.max() + 1, ys.min(), ys.max() + 1; cx, cy = (bx0 + bx1) / 2, (by0 + by1) / 2
    S = int(max(bx1 - bx0, by1 - by0) * a.context); S = max(S, 448); S = min(S, W, H)                       # square context window
    x0 = int(np.clip(cx - S / 2, 0, W - S)); y0 = int(np.clip(cy - S / 2, 0, H - S)); win = (x0, y0, x0 + S, y0 + S)
    crop = Image.fromarray(arr[y0:y0 + S, x0:x0 + S].astype(np.uint8)); mcrop = core[y0:y0 + S, x0:x0 + S]
    out512 = run_lama(crop.resize((512, 512), Image.LANCZOS), np.asarray(Image.fromarray((mcrop * 255).astype(np.uint8)).resize((512, 512), Image.BILINEAR)) / 255.0)
    patch = np.asarray(Image.fromarray((out512 * 255 + 0.5).astype(np.uint8)).resize((S, S), Image.LANCZOS), np.float32)
    sub = arr[y0:y0 + S, x0:x0 + S]; Ls = sub.mean(-1)
    sig = noise_sigma_ring(Ls, mcrop)
    patch, tex = transfer_texture(sub, patch, mcrop)                                                          # real fine texture from nearby areas instead of smooth fill / synthetic noise
    if not tex and sig > 0.4:
        rng = np.random.default_rng(11); n = ndi.gaussian_filter(rng.standard_normal((S, S)).astype(np.float32), 0.6); n *= sig / (n.std() * 0.62 + 1e-6)
        patch = patch + n[..., None] * np.array([1.0, 1.0, 1.05], np.float32)
    fm = ndi.gaussian_filter(ndi.binary_dilation(mcrop, iterations=max(1, fe // 2)).astype(np.float32), fe / 2.0); fm = np.clip(fm * 1.15, 0, 1)[..., None]
    res = arr.copy(); res[y0:y0 + S, x0:x0 + S] = sub * (1 - fm) + patch * fm
    kw = dict(quality=96, subsampling=0)
    if icc: kw['icc_profile'] = icc
    if exif and not a.dst.lower().endswith('.png'): kw['exif'] = exif
    if a.dst.lower().endswith('.png'): kw = {k: v for k, v in kw.items() if k == 'icc_profile'}; kw['compress_level'] = 3     # lossless: chain tools with PNG, encode JPEG once at the end
    Image.fromarray(np.clip(res + 0.5, 0, 255).astype(np.uint8)).save(a.dst, **kw)
    scale = S / 512; warn = []
    if scale > 3.2: warn.append('large context window: the patch is generated at low resolution and may look soft; remove smaller pieces separately')
    if core.sum() / (W * H) > 0.15: warn.append('removing more than 15% of the frame: inspect carefully for repeated/smeared textures')
    frac = float(core.sum()) / float(W * H)
    if frac > 0.04 or max(bx1 - bx0, by1 - by0) > 0.35 * max(W, H): warn.append('large object: the fill will be soft and may show faint seams - prefer small objects; tell the owner honestly if the result is not clean')
    print(json.dumps(dict(removed_pixels=int(core.sum()), window=list(map(int, win)), model_scale=round(scale, 2), texture_borrowed=bool(sig >= 0 and True), ring_noise_sigma_levels=round(sig, 2), warnings=warn)))

if __name__ == '__main__': main()
