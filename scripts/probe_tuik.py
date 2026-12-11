"""Geçici: TÜİK'te 1515.2x (mısır yağı) GTİP kodlarını ve yıllarını listeler."""
import sys
sys.path.insert(0, ".")
from playwright.sync_api import sync_playwright
from scraper import qlik_client as Q

def cube(pg, doc, dims, measures, rid, n=600):
    hc = Q._call(pg, "CreateSessionObject", [{"qInfo": {"qType": "probe"}, "qHyperCubeDef": {
        "qDimensions": [{"qDef": {"qFieldDefs": [d]}} for d in dims],
        "qMeasures": [{"qDef": {"qDef": m}} for m in measures], "qInitialDataFetch": []}}], handle=doc, req_id=rid)["result"]["qReturn"]["qHandle"]
    lay = Q._call(pg, "GetLayout", [], handle=hc, req_id=rid + 1)["result"]["qLayout"]["qHyperCube"]
    total = lay["qSize"]["qcy"]; w = len(dims) + len(measures)
    out = []; top = 0; r = rid + 2
    while top < min(total, n):
        h = min(100, total - top)
        m = Q._call(pg, "GetHyperCubeData", ["/qHyperCubeDef", [{"qLeft": 0, "qTop": top, "qWidth": w, "qHeight": h}]], handle=hc, req_id=r)["result"]["qDataPages"][0]["qMatrix"]
        if not m: break
        out += [[c.get("qText") for c in row] for row in m]; top += len(m); r += 1
    return total, out

with sync_playwright() as pw:
    b = pw.chromium.launch(headless=True); pg = b.new_page(); pg.add_init_script(Q._INIT_SCRIPT)
    pg.goto(Q.MASHUP_URL, wait_until="networkidle", timeout=90_000)
    pg.wait_for_function("(a) => Object.keys(window.__qlikSockets || {}).some(k => k.indexOf(a) !== -1)", arg=Q.APP_ID, timeout=90_000)
    doc = Q._call(pg, "OpenDoc", [Q.APP_ID, "", "", "", False], req_id=92_001)["result"]["qReturn"]["qHandle"]
    s = '{<ISTPOZ={"1515*"}>}'
    total, rows = cube(pg, doc, ["ISTPOZ", "ISTPOZ_ADI"], [f"Min({s} YIL)", f"Max({s} YIL)", f"Sum({s} DOLAR)"], 92_010)
    print("1515* kod sayısı:", total)
    for r in sorted(rows):
        print("  ", r)
    total, rows = cube(pg, doc, ["YIL", "AY"], ["Sum(DOLAR)"], 92_200, n=1000)
    per = sorted((int(r[0]), int(r[1])) for r in rows if r[0] and r[1] and r[0].isdigit() and r[1].isdigit())
    print("\nTÜİK uygulamasındaki son 4 dönem (sayısal sıralı):", per[-4:])
    b.close()
