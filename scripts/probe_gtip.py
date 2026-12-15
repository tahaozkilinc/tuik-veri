"""Geçici: TÜİK'te 2306.30* GTİP kodlarını, adlarını ve veri yıllarını listeler."""
import sys
sys.path.insert(0, ".")
from playwright.sync_api import sync_playwright
from scraper import qlik_client as Q

with sync_playwright() as pw:
    b = pw.chromium.launch(headless=True); pg = b.new_page(); pg.add_init_script(Q._INIT_SCRIPT)
    pg.goto(Q.MASHUP_URL, wait_until="networkidle", timeout=90_000)
    pg.wait_for_function("(a) => Object.keys(window.__qlikSockets || {}).some(k => k.indexOf(a) !== -1)", arg=Q.APP_ID, timeout=90_000)
    doc = Q._call(pg, "OpenDoc", [Q.APP_ID, "", "", "", False], req_id=93_001)["result"]["qReturn"]["qHandle"]
    s = '{<ISTPOZ={"2306*"}>}'
    hc = Q._call(pg, "CreateSessionObject", [{"qInfo": {"qType": "probe"}, "qHyperCubeDef": {
        "qDimensions": [{"qDef": {"qFieldDefs": ["ISTPOZ"]}}, {"qDef": {"qFieldDefs": ["ISTPOZ_ADI"]}}],
        "qMeasures": [{"qDef": {"qDef": f"Min({s} YIL)"}}, {"qDef": {"qDef": f"Max({s} YIL)"}},
                      {"qDef": {"qDef": f"Sum({{<ISTPOZ={{\"2306*\"}}, IHRITH={{'İthalat'}}, YIL={{2025}}>}} DOLAR)"}},
                      {"qDef": {"qDef": f"Sum({{<ISTPOZ={{\"2306*\"}}, IHRITH={{'İhracat'}}, YIL={{2025}}>}} DOLAR)"}},
                      {"qDef": {"qDef": f"Max({{<ISTPOZ={{\"2306*\"}}, YIL={{2026}}>}} AY)"}}],
        "qInitialDataFetch": []}}], handle=doc, req_id=93_002)["result"]["qReturn"]["qHandle"]
    lay = Q._call(pg, "GetLayout", [], handle=hc, req_id=93_003)["result"]["qLayout"]["qHyperCube"]
    n = lay["qSize"]["qcy"]
    m = Q._call(pg, "GetHyperCubeData", ["/qHyperCubeDef", [{"qLeft": 0, "qTop": 0, "qWidth": 7, "qHeight": min(n, 200)}]], handle=hc, req_id=93_004)["result"]["qDataPages"][0]["qMatrix"]
    print("2306* kod sayısı:", n)
    print("kod | ad | ilk yıl | son yıl | 2025 ithalat $ | 2025 ihracat $ | 2026 son ay")
    for r in sorted([[c.get("qText") for c in row] for row in m]):
        print("  ", " | ".join(str(x) for x in r))
    b.close()
