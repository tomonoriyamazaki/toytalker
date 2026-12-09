"""NC ファイル（G コード）を読んで、刃の中心が通る範囲・深さの段・送りごとの道のり・切削時間・
途中の引き上げ・真下への切り込み・斜め進入の最大角を表示する。CAM を替えたときに、前の NC と比べるための物。

使い方:  python gcode_stat.py a.cnc b.nc ...
"""
import re, sys, math
def stat(path):
    x = y = 0.0; z = 10.0; f = 0.0; mode = 0
    cut_len = 0.0; t = 0.0; rap = 0.0; retracts = 0
    xs, ys, zs, feeds = [], [], set(), {}
    plunges = []; maxang = 0.0   # 真下への切り込み（XY が動かず Z が下がる、材料の中）
    for line in open(path, encoding="utf-8", errors="replace"):
        line = re.sub(r"\(.*?\)", "", line).strip()
        if not line or line.startswith("%"): continue
        w = dict()
        for k, v in re.findall(r"([A-Z])\s*(-?\d*\.?\d+)", line):
            w.setdefault(k, []).append(float(v))
        for g in w.get("G", []):
            if g in (0, 1, 2, 3): mode = int(g)
        if "F" in w: f = w["F"][-1]
        if not any(k in w for k in "XYZ"): continue
        nx = w.get("X", [x])[-1]; ny = w.get("Y", [y])[-1]; nz = w.get("Z", [z])[-1]
        dxy = math.hypot(nx - x, ny - y)
        if mode in (2, 3) and ("I" in w or "J" in w):
            i = w.get("I", [0])[-1]; j = w.get("J", [0])[-1]; r = math.hypot(i, j)
            a0 = math.atan2(y - (y + j), x - (x + i)); a1 = math.atan2(ny - (y + j), nx - (x + i))
            da = (a1 - a0) if mode == 3 else (a0 - a1)
            if da <= 1e-9: da += 2 * math.pi
            dxy = r * da
        d = math.hypot(dxy, nz - z)
        if mode == 0:
            rap += d
            if nz > z + 1 and z <= 0.01: retracts += 1
        else:
            cut_len += d; t += d / f if f else 0
            feeds[f] = feeds.get(f, 0) + d
            if min(z, nz) <= 0.001:
                xs += [x, nx]; ys += [y, ny]; zs.add(round(nz, 3))
                if dxy < 1e-6 and nz < z: plunges.append((round(x, 2), round(y, 2), round(z, 2), round(nz, 2), f))
                elif nz < z - 1e-6: maxang = max(maxang, math.degrees(math.atan2(z - nz, dxy)))
        x, y, z = nx, ny, nz
    print(path.split("/")[-1].split("\\")[-1])
    print(f"  刃の中心の範囲 X {min(xs):.3f}..{max(xs):.3f}  Y {min(ys):.3f}..{max(ys):.3f}  最深 Z {min(zs):.3f}")
    print(f"  Z の段: {sorted(z for z in zs if z <= 0)[::-1]}")
    print(f"  送りごとの道のり mm: { {k: round(v) for k, v in sorted(feeds.items())} }")
    print(f"  切削の道のり {cut_len:.0f} mm  早送り {rap:.0f} mm  切削時間 {t:.1f} 分  途中の引き上げ {retracts} 回  真下への切り込み {len(plunges)} 回 {plunges[:3]}  斜め進入の最大角 {maxang:.1f}°")
for p in sys.argv[1:]: stat(p)
