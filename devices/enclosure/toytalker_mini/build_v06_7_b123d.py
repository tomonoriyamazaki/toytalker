"""v0.6.7 を build123d で組む。v0.6.6（build_v06_6_b123d.py）から中の高さ inner_h だけを 0.2 低くした版（9.4 → 9.2、薄型 5.4 → 5.2）。
基板の高さ（board_top）は同じで、蓋の裏・縁・爪・溝・ひさしが 0.2 下がる。USB ふたは厚さ 0.83 → 0.63、ボタンの突起は 0.2 短くなる。

使い方:  python build_v06_6_b123d.py [sw02|sw02_thin|v03] [--release] [--show]
出力:    build_out/ に toytalker_mini_v0.6.7_<variant>.step と、部品ごとの _box.stl / _lid.stl / _knob.stl
         （build_out は git に入れない。印刷は python print/slice_p2s.py v0.6.7_<variant> --src build_out）
--release: 版を確定するとき。STEP をこのフォルダへ、STL を print/ へ書く（同じ名前があれば上書き）
--show:    ブラウザのビューア（python -m ocp_viewer --port 3939 で起動しておく）へ送る
環境:    pip install build123d ocp_viewer（Windows では .local/cad-venv に入れてある）
"""
import sys
from pathlib import Path
from build123d import (
    Align, Axis, Box, Compound, Cylinder, Face, GeomType, Plane, Pos, Solid, Vector, Wire,
    chamfer, export_step, export_stl, fillet,
)

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
args = [a for a in sys.argv[1:] if not a.startswith("--")]
VARIANT = args[0] if args else "sw02"
SW02 = "sw02" in VARIANT
THIN = "thin" in VARIANT

# ---------- パラメータ（mm） ----------
board = 40.0            # 基板の一辺
gap = 0.2               # 基板と内壁のすき間（片側）
wall = 1.3              # 側壁と底の厚さ
inner_h = 5.2 if THIN else 9.2   # v0.6.6 は 5.4 / 9.4
board_top = 1.0 if THIN else 5.0
lid_t = 1.3
corner_r = 1.3
hook_len = 2.6; hook_w = 6.0; hook_t = 1.0
barb = 0.25; groove_clear = 0.1; groove_h = 1.2; barb_h = 0.8
hook_root_r = 0.3; hook_root_r_in = 0.6; rim_chamfer = 0.4
usb_w = 9.6; usb_h = 3.8
sw_slot_l = 5.8 if SW02 else 3.4
sw_slot_h = 1.5 if SW02 else 1.0
btn_nub_d = 3.0; btn_clear = 0.2; btn_tongue_t = 0.6
spk_hole_d = 1.6; strap_hole_d = 2.0

in0 = -gap; in1 = board + gap
out0 = in0 - wall; out1 = in1 + wall
z_floor = wall
z_rim = wall + inner_h
z_lid_top = z_rim + lid_t
z_board_top = z_floor + board_top

# ---------- 道具 ----------
MIN3 = (Align.MIN, Align.MIN, Align.MIN)

def blk(x1, y1, z1, x2, y2, z2):
    """2 つの隅で決まる直方体"""
    xa, xb = sorted((x1, x2)); ya, yb = sorted((y1, y2)); za, zb_ = sorted((z1, z2))
    return Pos(xa, ya, za) * Box(xb - xa, yb - ya, zb_ - za, align=MIN3)

def prism(points, direction):
    """3D の多角形を direction へ押し出した柱"""
    return Solid.extrude(Face(Wire.make_polygon([Vector(*p) for p in points], close=True)), Vector(*direction))

def prism_yz(pts_yz, x0, x1):
    return prism([(x0, y, z) for (y, z) in pts_yz], (x1 - x0, 0, 0))

def rounded_plate(z0, z1):
    s = blk(out0, out0, z0, out1, out1, z1)
    return fillet(s.edges().filter_by(Axis.Z), corner_r)

def near(a, b, tol=0.02):
    return abs(a - b) < tol

def horiz_edges(shape, z, xs, ys):
    """高さ z にある直線の稜線のうち、X が xs のどれか（Y 方向の線）か、Y が ys のどれか（X 方向の線）"""
    out = []
    for e in shape.edges().filter_by(GeomType.LINE):
        bb = e.bounding_box()
        if not (near(bb.min.Z, z) and near(bb.max.Z, z)):
            continue
        if any(near(bb.min.X, v) and near(bb.max.X, v) for v in xs) or \
           any(near(bb.min.Y, v) and near(bb.max.Y, v) for v in ys):
            out.append(e)
    if not out:
        raise RuntimeError(f"no edges at z={z}")
    return out

# ---------- 箱 ----------
box = rounded_plate(0, z_rim) - blk(in0, in0, z_floor, in1, in1, z_rim)

# USB-C 穴（左の壁）。縁まで切り上げる（開いた分は蓋の USB ふたが埋める）
usb_cy = board - 18.825; usb_cz = z_board_top + 3.33 / 2
usb_top = usb_cz + usb_h / 2
box -= blk(-2.0, usb_cy - usb_w / 2, usb_cz - usb_h / 2, 0, usb_cy + usb_w / 2, z_rim + 0.1)

# スライドスイッチ（奥の壁）
sw_cx = 5.42 if SW02 else 5.5
sw_cz = z_board_top + (0.75 if SW02 else 0.4)
box -= blk(sw_cx - sw_slot_l / 2, in1 - 0.05, sw_cz - sw_slot_h / 2, sw_cx + sw_slot_l / 2, out1 + 0.5, sw_cz + sw_slot_h / 2)
if SW02:
    box -= blk(sw_cx - sw_slot_l / 2, in1 - 0.05, sw_cz, sw_cx + sw_slot_l / 2, out1 + 0.05, z_rim + 0.1)
else:
    rec_w, rec_h, rec_d = 3.0, 1.3, 0.5
    box -= blk(sw_cx - rec_w, out1 - rec_d, sw_cz - rec_h, sw_cx + rec_w, out1 + 0.5, sw_cz + rec_h)

# 爪の溝（内壁）
z_hook_bot = z_rim - hook_len
groove_d = barb + groove_clear
groove_z0 = z_hook_bot - 0.2
hooks = [("L", 32.0), ("R", 30.0), ("B", 20.0), ("F", 20.0)]
gw = hook_w + 0.4
for side, c in hooks:
    z0, z1 = groove_z0, groove_z0 + groove_h
    if side == "L": box -= blk(in0 - groove_d, c - gw / 2, z0, in0, c + gw / 2, z1)
    if side == "R": box -= blk(in1, c - gw / 2, z0, in1 + groove_d, c + gw / 2, z1)
    if side == "B": box -= blk(c - gw / 2, in1, z0, c + gw / 2, in1 + groove_d, z1)
    if side == "F": box -= blk(c - gw / 2, in0 - groove_d, z0, c + gw / 2, in0, z1)

# 指掛かり（手前の壁の上端の中央）
box -= blk(16.0, out0 - 0.05, z_rim - 0.8, 24.0, in0 + 0.05, z_rim + 0.05)
# 内側の上縁の面取り
box = chamfer(horiz_edges(box, z_rim, (in0, in1), (in0, in1)), rim_chamfer)

if THIN:
    for yy in (16.85, 25.5):   # USB コネクタの脚の逃げ
        box -= blk(in0, yy - 0.9, z_floor - 0.6, 7.0, yy + 0.9, z_floor + 0.05)
    box -= Pos(14.1, board - 18.574, 0) * Cylinder(1.6 / 2, wall + 0.05, align=(Align.CENTER, Align.CENTER, Align.MIN))  # マイク穴

# 吊り具（右の壁の外）
lug_x1 = out1 + 5.5; lug_z0 = 1.8 if THIN else 4.5; lug_z1 = lug_z0 + 3.0
lug = blk(out1 - 0.2, 16.0, lug_z0, lug_x1, 24.0, lug_z1)
lug = fillet([e for e in lug.edges().filter_by(Axis.Y) if near(e.center().X, lug_x1)], 1.4)
box += lug
box -= Plane((out1 + 3.3, 15.0, lug_z0 + 1.5), z_dir=(0, 1, 0)) * Cylinder(strap_hole_d / 2, 10.0, align=(Align.CENTER, Align.CENTER, Align.MIN))

# ---------- 蓋 ----------
lid = rounded_plate(z_rim, z_lid_top)
lid = fillet(lid.edges().group_by(Axis.Z)[-1], 0.6)

# 爪（壁に沿った幅広のスカート）と根元の丸み
skirts = [("L", 27.0, in1 - 1.5), ("R", 16.0, in1 - 1.5), ("B", in0 + 1.5, in1 - 1.5), ("F", 15.0, 26.0)]
for side, a, b in skirts:
    if side == "L": lid += blk(in0 + 0.1, a, z_hook_bot, in0 + 0.1 + hook_t, b, z_rim)
    if side == "R": lid += blk(in1 - 0.1 - hook_t, a, z_hook_bot, in1 - 0.1, b, z_rim)
    if side == "B": lid += blk(a, in1 - 0.1 - hook_t, z_hook_bot, b, in1 - 0.1, z_rim)
    if side == "F": lid += blk(a, in0 + 0.1, z_hook_bot, b, in0 + 0.1 + hook_t, z_rim)
root_out = (in0 + 0.1, in1 - 0.1); root_in = (in0 + 0.1 + hook_t, in1 - 0.1 - hook_t)
lid = fillet(horiz_edges(lid, z_rim, root_out, root_out), hook_root_r)
# 内側の丸みは「角柱 − 円柱」を足して作る。左と奥・右と奥のスカートの端で丸みどうしが重なり、
# OCCT のフィレットはそこで失敗する（1 本ずつなら通るが、2 本目で失敗する）
r = hook_root_r_in
for side, a, b in skirts:
    if side in ("L", "R"):
        xe = in0 + 0.1 + hook_t if side == "L" else in1 - 0.1 - hook_t
        s = 1 if side == "L" else -1
        cove = blk(xe, a, z_rim - r, xe + s * r, b, z_rim) \
            - Plane((xe + s * r, a - 0.1, z_rim - r), z_dir=(0, 1, 0)) * Cylinder(r, b - a + 0.2, align=(Align.CENTER, Align.CENTER, Align.MIN))
    else:
        ye = in0 + 0.1 + hook_t if side == "F" else in1 - 0.1 - hook_t
        s = 1 if side == "F" else -1
        cove = blk(a, ye, z_rim - r, b, ye + s * r, z_rim) \
            - Plane((a - 0.1, ye + s * r, z_rim - r), z_dir=(1, 0, 0)) * Cylinder(r, b - a + 0.2, align=(Align.CENTER, Align.CENTER, Align.MIN))
    lid += cove

# 返し: 断面（u = 爪の面から外へ, z）を最初から斜面つきで描く（下は 45° の導入面、上は抜くときの斜面）
p = barb + 0.1
c_lo = p - 0.02; c_up_h = barb_h - p - 0.02
prof = [(0, 0), (p - c_lo, 0), (p, c_lo), (p, barb_h - c_up_h), (p - c_lo, barb_h), (0, barb_h)]
for side, c in hooks:
    if side == "L": lid += prism([(in0 + 0.1 - u, c - hook_w / 2, z_hook_bot + z) for u, z in prof], (0, hook_w, 0))
    if side == "R": lid += prism([(in1 - 0.1 + u, c - hook_w / 2, z_hook_bot + z) for u, z in prof], (0, hook_w, 0))
    if side == "B": lid += prism([(c - hook_w / 2, in1 - 0.1 + u, z_hook_bot + z) for u, z in prof], (hook_w, 0, 0))
    if side == "F": lid += prism([(c - hook_w / 2, in0 + 0.1 - u, z_hook_bot + z) for u, z in prof], (hook_w, 0, 0))

# ボタンの板ばね（S2 の真上。U 字スリット＋裏から薄く＋突起）
bx, by = 17.9, board - 20.6
tx0, tx1 = bx - 5.0, bx + 5.0; ty0, ty1 = by - 2.0, by + 10.0
slit = 0.5
lid -= blk(tx0 - slit, ty0 - slit, z_rim, tx1 + slit, ty1 + 1.0, z_rim + lid_t - btn_tongue_t)
for r in ((tx0 - slit, ty0 - slit, tx0, ty1), (tx1, ty0 - slit, tx1 + slit, ty1), (tx0, ty0 - slit, tx1, ty0)):
    lid -= blk(r[0], r[1], z_rim, r[2], r[3], z_lid_top + 0.05)
nub_bot = z_board_top + 2.5 + btn_clear
nub_top = z_rim + (lid_t - btn_tongue_t)
lid += Pos(bx, by, nub_bot) * Cylinder(btn_nub_d / 2, nub_top - nub_bot, align=(Align.CENTER, Align.CENTER, Align.MIN))

# 音抜き穴（スピーカー中心の真上、3×3）
sx, sy = 29.5, board - 29.5
for i in (-1, 0, 1):
    for j in (-1, 0, 1):
        lid -= Pos(sx + 4.5 * i, sy + 4.5 * j, z_rim) * Cylinder(spk_hole_d / 2, lid_t + 0.05, align=(Align.CENTER, Align.CENTER, Align.MIN))

# USB ふた
lid += blk(out0, usb_cy - usb_w / 2 + 0.15, usb_top, in0, usb_cy + usb_w / 2 - 0.15, z_rim)

# ---------- スイッチのつまみ（v0.2 スイッチ用） ----------
parts = {"box": box, "lid": lid}
if SW02:
    zb = z_board_top; y0 = out1
    kn_x0, kn_x1 = sw_cx - 5.0, sw_cx + 5.0
    rl_x0, rl_x1 = 0.0, 11.6
    box += prism_yz([(y0 - 0.1, 0), (y0 + 1.5, 0), (y0 + 1.5, zb - 1.05), (y0 + 0.7, zb - 1.85), (y0 - 0.1, zb - 1.85)], rl_x0, rl_x1)   # レール
    lid += prism_yz([(y0 - 0.7, z_lid_top), (y0 + 1.5, z_lid_top), (y0 + 1.5, zb + 2.55), (y0 + 0.7, zb + 3.35),
                     (y0 + 0.1, zb + 3.35), (y0 + 0.1, z_rim), (y0 - 0.7, z_rim)], rl_x0, rl_x1)                                     # ひさし
    knob = prism_yz([(y0 + 0.1, zb - 1.75), (y0 + 0.6, zb - 1.75), (y0 + 1.5, zb - 0.85), (y0 + 1.5, zb + 2.35),
                     (y0 + 0.6, zb + 3.25), (y0 + 0.1, zb + 3.25)], kn_x0, kn_x1)
    knob += blk(sw_cx - 2.0, 40.9, zb + 0.2, sw_cx + 2.0, y0 + 0.15, zb + 3.0)                 # 舌
    for sgn in (-1, 1):
        knob += blk(sw_cx + sgn * 0.8, 39.6, zb + 0.2, sw_cx + sgn * 2.0, 40.95, zb + 1.4)     # 指
    for dx in (-2.6, 0.0, 2.6):
        knob -= blk(sw_cx + dx - 0.4, y0 + 1.0, zb - 0.9, sw_cx + dx + 0.4, y0 + 1.6, zb + 2.4)  # 指溝
    parts = {"box": box, "lid": lid, "knob": knob}

# ---------- 報告と書き出し ----------
names = {"box": "箱", "lid": "蓋", "knob": "つまみ"}
colors = {"box": "lightsteelblue", "lid": "orange", "knob": "seagreen"}
solids = {}
for k, s in parts.items():
    sol = s.solids()
    if len(sol) != 1:
        raise RuntimeError(f"{k}: solid が {len(sol)} 個（1 個のはず）")
    solids[k] = sol[0]
    solids[k].label = k
    bb = s.bounding_box()
    print(f"body {names[k]}: ({bb.min.X:.2f},{bb.min.Y:.2f},{bb.min.Z:.2f})-({bb.max.X:.2f},{bb.max.Y:.2f},{bb.max.Z:.2f}) "
          f"vol={s.volume / 1000:.3f}cm3 faces={len(s.faces())}")
keys = list(solids)
for i in range(len(keys)):
    for j in range(i + 1, len(keys)):
        inter = solids[keys[i]] & solids[keys[j]]
        v = inter.volume if inter is not None and inter else 0.0
        print(f"interference {names[keys[i]]}×{names[keys[j]]}: {v:.4f} mm3")

if __name__ == "__main__":
    here = Path(__file__).parent
    release = "--release" in sys.argv
    step_dir = here if release else here / "build_out"
    stl_dir = here / "print" if release else here / "build_out"
    step_dir.mkdir(exist_ok=True)
    stem = f"toytalker_mini_v0.6.7_{VARIANT}"
    asm = Compound(label=stem, children=list(solids.values()))
    export_step(asm, str(step_dir / f"{stem}.step"))
    for k, s in solids.items():
        export_stl(s, str(stl_dir / f"{stem}_{k}.stl"))
    print("wrote", step_dir / f"{stem}.step")
    if "--show" in sys.argv:
        from ocp_viewer import show, set_port
        set_port(3939)
        show(*solids.values(), names=list(solids), colors=[colors[k] for k in solids])
