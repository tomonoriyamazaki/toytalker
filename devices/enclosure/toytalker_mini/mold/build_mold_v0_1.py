import adsk.core, adsk.fusion, adsk.cam
import json, os, uuid

# 型 v0.1（2026-12-05 に KitMill SR200 で削る分）。Fusion で実行すると、新しい文書に
#   練習板（80×80×10、くぼみ 20×20×1.3）
#   蓋の型_下（80×80×20、くぼみ 43×43×1.3。裏の形を省いた板だけの蓋）
#   蓋の型_上（80×80×20、平らなまま。樹脂の入口は成形機を測ってから彫る）
# を作り、製造（CAM）のセットアップ・加工を組んで、NC を mold/nc/ へ書き出す。
# 回転数はプログラムから変えられず現地で決まるので、同じ形を 10,000 回転用と 5,600 回転用の
# 2 通りの送りで用意する。刃を替えるたびに Z の原点を取り直すので、NC は刃ごとに分ける。
# 原点は板の上面・左手前の角（X は右、Y は奥、Z は上）。

MM = 0.1  # Fusion API は cm
NC_DIR = r"C:\Users\exodj\projects\toytalker\.claude\worktrees\enclosure-cnc\devices\enclosure\toytalker_mini\mold\nc"
POST = True
STOP_AFTER = None   # 途中で止めて確かめるとき: 'cad' / 'ops' / 'gen'

PLATE = 80.0
DEPTH = 1.3       # 蓋の板の厚さ = くぼみの深さ
CORNER_R = 1.3    # くぼみの縦の角（2mm の刃で仕上げる。3mm の刃だけなら R1.6 以上が要る）

# 削る条件。出発点は公式の例（CL200、A7075、直径 2mm、切り込み 0.2mm、送り毎分 300mm、10,000 回転）。
# 5,600 回転用は 1 刃あたりの送りが同じになるよう、送りを 0.56 倍にした。
RPMS = {
    10000: dict(cut=300, ramp=100, plunge=60),
    5600:  dict(cut=170, ramp=55,  plunge=35),
}
ROUGH = dict(stepdown=0.2, stepover=1.2, wall_stock=0.1)   # 3mm の刃: 荒削りと底の仕上げ
FINISH = dict(stepdown=0.5)                                # 2mm の刃: 壁と角の仕上げ（横の取りしろ 0.1〜0.22）


def tool_json(d, flute, shank, oal, stick, num, pid):
    return json.dumps({
        "BMC": "carbide", "GRADE": "Mill Generic",
        "description": f"{pid} d{d} L{flute} shank{shank}",
        "geometry": {"CSP": False, "DC": d, "HAND": True, "LB": stick, "LCF": flute, "NOF": 2, "NT": 1,
                     "OAL": oal, "RE": 0, "SFDM": shank, "SIG": 0, "TA": 0, "TP": 0,
                     "shoulder-length": flute, "thread-profile-angle": 60,
                     "tip-diameter": d, "tip-length": 0, "tip-offset": 0},
        "guid": str(uuid.uuid4()),
        "post-process": {"break-control": False, "comment": "", "diameter-offset": num, "length-offset": num,
                         "live": True, "manual-tool-change": True, "number": num, "turret": 0},
        "product-id": pid, "product-link": "",
        "start-values": {"presets": [{
            "description": "", "guid": str(uuid.uuid4()), "n": 10000, "n_ramp": 10000, "name": "A7075",
            "tool-coolant": "disabled", "use-stepdown": False, "use-stepover": False,
            "v_f": 300, "v_f_leadIn": 300, "v_f_leadOut": 300, "v_f_plunge": 60, "v_f_ramp": 100, "v_f_retract": 1000}]},
        "type": "flat end mill", "unit": "millimeters", "vendor": "MISUMI"})


def run(_context: str):
    app = adsk.core.Application.get()
    ui = app.userInterface
    doc = app.documents.add(adsk.core.DocumentTypes.FusionDesignDocumentType)
    des = adsk.fusion.Design.cast(app.activeProduct)
    des.designType = adsk.fusion.DesignTypes.ParametricDesignType
    root = des.rootComponent
    V = adsk.core.ValueInput

    # ---------- 形 ----------
    def plate(name, x0, thick, pocket_w):
        occ = root.occurrences.addNewComponent(adsk.core.Matrix3D.create())
        comp = occ.component; comp.name = name
        sk = comp.sketches.add(comp.xYConstructionPlane); sk.name = name + "_外形"
        sk.sketchCurves.sketchLines.addTwoPointRectangle(
            adsk.core.Point3D.create(x0*MM, 0, 0), adsk.core.Point3D.create((x0+PLATE)*MM, PLATE*MM, 0))
        ext = comp.features.extrudeFeatures.addSimple(
            sk.profiles.item(0), V.createByReal(thick*MM), adsk.fusion.FeatureOperations.NewBodyFeatureOperation)
        body = ext.bodies.item(0); body.name = name
        if pocket_w:
            top = [f for f in body.faces
                   if abs(f.boundingBox.minPoint.z - thick*MM) < 1e-6 and abs(f.boundingBox.maxPoint.z - thick*MM) < 1e-6][0]
            sk2 = comp.sketches.add(top); sk2.name = name + "_くぼみ"
            c = x0 + PLATE/2; h = pocket_w/2
            p1 = sk2.modelToSketchSpace(adsk.core.Point3D.create((c-h)*MM, (PLATE/2-h)*MM, thick*MM))
            p2 = sk2.modelToSketchSpace(adsk.core.Point3D.create((c+h)*MM, (PLATE/2+h)*MM, thick*MM))
            sk2.sketchCurves.sketchLines.addTwoPointRectangle(p1, p2)
            prof = [sk2.profiles.item(i) for i in range(sk2.profiles.count)
                    if abs(sk2.profiles.item(i).areaProperties().area - (pocket_w*MM)**2) < 1e-6][0]
            cut = comp.features.extrudeFeatures.addSimple(
                prof, V.createByReal(-DEPTH*MM), adsk.fusion.FeatureOperations.CutFeatureOperation)
            cut.name = name + "_くぼみ"
            col = adsk.core.ObjectCollection.create()
            for e in body.edges:
                g = e.geometry
                if (g.objectType == adsk.core.Line3D.classType()
                        and abs(g.startPoint.x-g.endPoint.x) < 1e-6 and abs(g.startPoint.y-g.endPoint.y) < 1e-6
                        and abs(e.length - DEPTH*MM) < 1e-6):
                    col.add(e)
            if col.count != 4: raise RuntimeError(f"{name}: 角の辺が {col.count} 本")
            fi = comp.features.filletFeatures.createInput()
            fi.addConstantRadiusEdgeSet(col, V.createByReal(CORNER_R*MM), False)
            comp.features.filletFeatures.add(fi).name = name + "_角R"
        print(name, "体積 cm3", round(body.volume, 4))
        return occ

    occ_practice = plate("練習板", 0, 10, 20.0)
    occ_lower = plate("蓋の型_下", 100, 20, 43.0)
    plate("蓋の型_上", 200, 20, None)

    if STOP_AFTER == 'cad': return

    # ---------- 製造（CAM） ----------
    ui.workspaces.itemById('CAMEnvironment').activate()
    cam = adsk.cam.CAM.cast(doc.products.itemByProductType('CAMProductType'))

    t3 = adsk.cam.Tool.createFromJson(tool_json(3, 9, 6, 50, 20, 1, "DLC-ALHEM2R3"))
    t2 = adsk.cam.Tool.createFromJson(tool_json(2, 6, 4, 40, 15, 2, "DLC-ALHEM2R2"))

    def setp(params, name, expr):
        p = params.itemByName(name)
        if p is None: raise RuntimeError(f"パラメータが無い: {name}")
        p.expression = expr

    def floor_face(occ, thick):
        body = occ.bRepBodies.item(0)
        z = (thick - DEPTH) * MM
        fs = [f for f in body.faces
              if abs(f.boundingBox.minPoint.z - z) < 1e-6 and abs(f.boundingBox.maxPoint.z - z) < 1e-6]
        if len(fs) != 1: raise RuntimeError(f"くぼみの底が {len(fs)} 面")
        return fs[0]

    def heights(params):
        setp(params, 'clearanceHeight_offset', '7 mm')   # 引き上げ高さ 3 の上 = 上面から 10
        setp(params, 'retractHeight_offset', '3 mm')
        setp(params, 'feedHeight_offset', '1 mm')

    def feeds(params, f):
        setp(params, 'tool_spindleSpeed', f"{rpm_now[0]} rpm")
        setp(params, 'tool_feedCutting', f"{f['cut']} mm/min")
        setp(params, 'tool_feedEntry', f"{f['cut']} mm/min")
        setp(params, 'tool_feedExit', f"{f['cut']} mm/min")
        setp(params, 'tool_feedRamp', f"{f['ramp']} mm/min")
        setp(params, 'tool_feedPlunge', f"{f['plunge']} mm/min")
        setp(params, 'tool_feedRetract', "1000 mm/min")

    rpm_now = [0]
    jobs = []   # (ファイル名, 加工)

    def make_setup(occ, thick, label, key, rpm):
        rpm_now[0] = rpm
        f = RPMS[rpm]
        si = cam.setups.createInput(adsk.cam.OperationTypes.MillingOperation)
        si.models = [occ.bRepBodies.item(0)]
        si.name = f"{label} {rpm}rpm"
        setup = cam.setups.add(si)
        sp = setup.parameters
        setp(sp, 'job_stockMode', "'default'")
        setp(sp, 'job_stockOffsetMode', "'simple'")
        setp(sp, 'job_stockOffsetSides', '0 mm')
        setp(sp, 'job_stockOffsetTop', '0 mm')
        setp(sp, 'job_stockOffsetBottom', '0 mm')
        setp(sp, 'wcs_origin_boxPoint', "'top 1'")      # 上面・左手前の角
        face = floor_face(occ, thick)

        # T1: 3mm の刃で荒削り＋底の仕上げ（壁に 0.1 残す）
        oi = setup.operations.createInput('pocket2d')
        oi.tool = t3
        oi.displayName = f"{label} T1 d3 くぼみ {rpm}rpm"
        op1 = setup.operations.add(oi)
        p = op1.parameters
        feeds(p, f); heights(p)
        setp(p, 'doMultipleDepths', 'true')
        setp(p, 'maximumStepdown', f"{ROUGH['stepdown']} mm")
        setp(p, 'maximumStepover', f"{ROUGH['stepover']} mm")
        setp(p, 'useStockToLeave', 'true')
        setp(p, 'stockToLeave', f"{ROUGH['wall_stock']} mm")
        setp(p, 'verticalStockToLeave', '0 mm')
        setp(p, 'rampType', "'helix'")
        setp(p, 'rampAngle', '2 deg')
        setp(p, 'rampClearanceHeight', '0.5 mm')
        cv = p.itemByName('pockets').value
        sels = cv.getCurveSelections()
        ps = sels.createNewPocketSelection()
        ps.inputGeometry = [face]
        cv.applyCurveSelections(sels)

        # T2: 2mm の刃で壁と角の仕上げ
        oi = setup.operations.createInput('contour2d')
        oi.tool = t2
        oi.displayName = f"{label} T2 d2 壁の仕上げ {rpm}rpm"
        op2 = setup.operations.add(oi)
        p = op2.parameters
        feeds(p, f); heights(p)
        setp(p, 'doMultipleDepths', 'true')
        setp(p, 'maximumStepdown', f"{FINISH['stepdown']} mm")
        setp(p, 'useStockToLeave', 'false')
        cv = p.itemByName('contours').value
        sels = cv.getCurveSelections()
        ps = sels.createNewPocketSelection()
        ps.inputGeometry = [face]
        cv.applyCurveSelections(sels)

        jobs.append((f"{key}_T1_d3_{rpm}rpm", op1))
        jobs.append((f"{key}_T2_d2_{rpm}rpm", op2))

    for rpm in RPMS:
        make_setup(occ_practice, 10, "練習板", "practice", rpm)
    for rpm in RPMS:
        make_setup(occ_lower, 20, "蓋の型_下", "lid_lower", rpm)

    if STOP_AFTER == 'ops': return

    fut = cam.generateAllToolpaths(False)
    while not fut.isGenerationCompleted:
        adsk.doEvents()

    for name, op in jobs:
        t = cam.getMachiningTime(op, 100, 1000, 0)
        print(name, "| 警告:", op.hasWarning, "| エラー:", op.hasError if hasattr(op, 'hasError') else '-',
              "| 道のり mm", round(t.feedDistance*10), "| 時間 分", round(t.machiningTime/60, 1))

    if STOP_AFTER == 'gen': return

    # ---------- NC の書き出し（刃ごと・回転数ごと） ----------
    # ポストは標準ライブラリの「KitMill series」（ORIGINALMIND）を自分のライブラリへ写して使う。
    # NCProgram.postProcess は成功を返すのにファイルが出なかったので、CAM.postProcess で書き出す。
    # useG43 は切る（刃を替えるたびに Z の原点を取り直すので、工具長の補正は使わない）。
    if not POST: return
    pl = adsk.cam.CAMManager.get().libraryManager.postLibrary
    q = pl.createQuery(adsk.cam.LibraryLocations.Fusion360LibraryLocation)
    q.vendor = 'ORIGINALMIND'
    post = [pc for pc in q.execute() if pc.description.startswith('KitMill series')][0]
    pl.importPostConfiguration(post, adsk.core.URL.create('user://'), 'kitmill_originalmind.cps')
    cps = os.path.join(cam.personalPostFolder, 'kitmill_originalmind.cps')
    os.makedirs(NC_DIR, exist_ok=True)
    for name, op in jobs:
        pi = adsk.cam.PostProcessInput.create(name, cps, NC_DIR, adsk.cam.PostOutputUnitOptions.DocumentUnitsOutput)
        pi.isOpenInEditor = False
        props = adsk.core.NamedValues.create()
        props.add('useG43', adsk.core.ValueInput.createByBoolean(False))
        pi.postProperties = props
        print("書き出し", name, cam.postProcess(op, pi))
