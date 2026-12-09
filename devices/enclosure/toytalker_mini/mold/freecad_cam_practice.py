"""練習板（80×80×10、くぼみ 20×20×1.3、角 R1.3）の NC を FreeCAD の CAM で作る試し（2026-12-09）。

Fusion の CAM（別ブランチの mold/build_mold_v0_1.py）と同じ条件で、Fusion なしで NC が出せるかを確かめるための物。
実機では削っていない。EdingCNC での読み込みも未確認。

使い方:  "C:/Users/<user>/AppData/Local/Programs/FreeCAD 1.1/bin/freecadcmd.exe" freecad_cam_practice.py
出力:    ../build_out/nc_freecad/ に fc_practice_T1_d3_<rpm>rpm.nc / fc_practice_T2_d2_<rpm>rpm.nc と .FCStd
         （.FCStd を FreeCAD の画面で開くと、CAM ワークベンチで刃の道とシミュレーションが見られる）
比べる:  python gcode_stat.py <Fusion の .cnc> <FreeCAD の .nc>   （刃の中心の範囲・深さ・送り・時間・進入の角度）

原点は板の上面・左手前の角（X は右、Y は奥、Z は上）。刃ごとに NC を分ける（刃を替えるたびに Z の原点を取り直す）。

FreeCAD 1.1.4 で分かったこと:
  - くぼみは Adaptive で作る。Pocket ＋ RampEntry は進入の角度を指定しても守られず（Helix で最大 29°、Ramp で 88°）、
    アルミには急すぎる。Adaptive は HelixAngle どおり（2°）に入る。
  - 壁の仕上げは Profile ＋ LeadInOut。開始点を壁の中ほどに指定し、AngleIn を 90 にしないと、
    角の削り残しの中へ真下に切り込む（既定では円弧が 0.01mm しか付かない）。
  - 画面なし（freecadcmd）では、刃が 2 本登録された状態で加工を作ると落ちる（PathUtils.findToolController）。
    加工を先に全部作ってから 2 本目の刃を足す。
  - Profile の角の円弧は半径 0.32（正しくは 0.30）で出る。ずれは 0.02mm 以下。
"""
import os
import traceback

import FreeCAD
import Part

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "build_out", "nc_freecad")
PLATE, THICK, POCKET, DEPTH, CORNER_R = 80.0, 10.0, 20.0, 1.3, 1.3
RPMS = {10000: dict(cut=300, plunge=60), 5600: dict(cut=170, plunge=35)}   # mm/min。Fusion 版と同じ
ROUGH = dict(stepdown=0.2, stepover_pct=40, wall_stock=0.1, helix_deg=2)    # 3mm の刃（横の送り 1.2mm = 40%）
FINISH = dict(stepdown=0.5, lead_r=0.5)                                     # 2mm の刃


def build(rpm, f):
    from Path.Main import Job as PathJob
    from Path.Op import Adaptive, Profile
    from Path.Tool import Controller as TC
    from Path.Dressup.Gui import LeadInOut
    from Path.Post.Processor import PostProcessorFactory

    doc = FreeCAD.newDocument(f"practice_{rpm}")
    body = doc.addObject("Part::Feature", "Practice")
    lo = (PLATE - POCKET) / 2
    pocket = Part.makeBox(POCKET, POCKET, DEPTH, FreeCAD.Vector(lo, lo, -DEPTH))
    pocket = pocket.makeFillet(CORNER_R, [e for e in pocket.Edges if abs(e.Length - DEPTH) < 1e-6])
    body.Shape = Part.makeBox(PLATE, PLATE, THICK, FreeCAD.Vector(0, 0, -THICK)).cut(pocket)
    doc.recompute()

    job = PathJob.Create("Job", [body], None)
    for p in ("ExtXneg", "ExtXpos", "ExtYneg", "ExtYpos", "ExtZneg", "ExtZpos"):
        setattr(job.Stock, p, 0)

    def controller(tc, num, d):
        tc.Label = f"T{num} d{d}"; tc.ToolNumber = num
        tc.Tool.Diameter = f"{d} mm"; tc.Tool.Label = f"T{num} d{d}"
        tc.SpindleSpeed = rpm
        tc.HorizFeed = f"{f['cut']} mm/min"; tc.VertFeed = f"{f['plunge']} mm/min"
        return tc

    def heights(op, stepdown):
        for p, v in (("ClearanceHeight", 10), ("SafeHeight", 3), ("StartDepth", 0), ("FinalDepth", -DEPTH), ("StepDown", stepdown)):
            op.setExpression(p, None)
            setattr(op, p, v)

    floor = [f"Face{i + 1}" for i, fc in enumerate(body.Shape.Faces)
             if abs(fc.BoundBox.ZMin + DEPTH) < 1e-6 and abs(fc.BoundBox.ZMax + DEPTH) < 1e-6]
    if len(floor) != 1:
        raise RuntimeError(f"くぼみの底が {len(floor)} 面")

    t1 = controller(job.Tools.Group[0], 1, 3)
    op1 = Adaptive.Create("Pocket_T1")      # 加工は刃が 1 本のうちに作る（上の注記）
    op2 = Profile.Create("Wall_T2")
    t2 = TC.Create("TC2"); job.Proxy.addToolController(t2); controller(t2, 2, 2)

    # T1: 3mm の刃で荒削り＋底の仕上げ（壁に 0.1 残す）
    op1.Base = [(body, floor)]; op1.ToolController = t1
    heights(op1, ROUGH["stepdown"])
    op1.StepOver = ROUGH["stepover_pct"]; op1.StockToLeave = ROUGH["wall_stock"]; op1.HelixAngle = ROUGH["helix_deg"]
    op1.Side = "Inside"; op1.OperationType = "Clearing"

    # T2: 2mm の刃で壁と角の仕上げ。削り終えた所（壁から 0.5 内側）へ降りて、円弧で壁へ入る
    op2.Base = [(body, floor)]; op2.ToolController = t2
    heights(op2, FINISH["stepdown"])
    op2.Side = "Inside"; op2.Direction = "CCW"; op2.UseComp = True
    op2.UseStartPoint = True; op2.StartPoint = FreeCAD.Vector(lo + POCKET - 1.0, PLATE / 2, 0)
    doc.recompute()
    lead = doc.addObject("Path::FeaturePython", "Wall_T2_lead")
    LeadInOut.ObjectDressup(lead)
    lead.Base = op2; lead.LeadIn = True; lead.LeadOut = True
    lead.StyleIn = "Arc"; lead.StyleOut = "Arc"
    lead.RadiusIn = FINISH["lead_r"]; lead.RadiusOut = FINISH["lead_r"]; lead.AngleIn = 90; lead.AngleOut = 90
    job.Proxy.addOperation(lead, op2)
    job.Operations.Group = [o for o in job.Operations.Group if o.Name != op2.Name]
    doc.recompute()

    # ポスト: LinuxCNC 形式（標準的な G コード）。工具長の補正と工具交換の命令は出さず、頭で M0（一時停止）する
    job.PostProcessor = "refactored_linuxcnc"
    job.PostProcessorArgs = ("--no-show-editor --no-tlo --no-tool_change --line-numbers --no-comments "
                             "--preamble 'G17 G40 G49 G80 G90 G94\\nM0'")
    job.SplitOutput = True; job.OrderOutputBy = "Tool"
    os.makedirs(OUT, exist_ok=True)
    names = {"T1": "T1_d3", "T2": "T2_d2"}
    for name, gcode in PostProcessorFactory.get_post_processor(job, "refactored_linuxcnc").export():
        key = next(v for k, v in names.items() if k in name)
        path = os.path.join(OUT, f"fc_practice_{key}_{rpm}rpm.nc")
        with open(path, "w", newline="\n") as fh:
            fh.write(gcode)
        print("wrote", path, len(gcode.splitlines()), "lines")
    doc.saveAs(os.path.join(OUT, f"fc_practice_{rpm}rpm.FCStd"))


try:
    for rpm, f in RPMS.items():
        build(rpm, f)
except Exception:
    # freecadcmd は例外の場所を表示しないので、自分で出す
    traceback.print_exc()
    with open(os.path.join(HERE, "freecad_cam_error.txt"), "w", encoding="utf-8") as fh:
        fh.write(traceback.format_exc())
