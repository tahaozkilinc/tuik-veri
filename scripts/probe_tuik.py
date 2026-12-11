"""Geçici: TÜİK dış ticaret verisinin veritabanı ↔ kaynak karşılaştırması."""
import os, sys
from collections import defaultdict
sys.path.insert(0, ".")
import yaml
from supabase import create_client
from playwright.sync_api import sync_playwright
from scraper import qlik_client as Q

c = create_client(os.environ["SUPABASE_URL"], os.environ["SUPABASE_SERVICE_ROLE_KEY"])
cfg = yaml.safe_load(open("config/targets.yaml", encoding="utf-8"))
codes = ["".join(ch for ch in e["code"] if ch.isdigit()) for e in cfg["gtip_codes"]]
names = {("".join(ch for ch in e["code"] if ch.isdigit())): e["name"] for e in cfg["gtip_codes"]}

# ---- 1) Veritabanı: tüm satırlar (sayfalı)
db = []
start = 0
while True:
    part = c.table("trade_stats").select("gtip_code,period_year,period_month,flow,country_code,value_usd,weight_kg").order("id").range(start, start + 999).execute().data
    db += part
    if len(part) < 1000:
        break
    start += 1000
print("DB toplam satır:", len(db))

def summarize(rows, label):
    per = defaultdict(lambda: defaultdict(lambda: [0, 0.0]))
    nomonth = 0
    for r in rows:
        if r["period_month"] is None:
            nomonth += 1
        k = (r["period_year"], r["period_month"] or 0)
        e = per[r["gtip_code"]][k]
        e[0] += 1
        e[1] += float(r["value_usd"] or 0)
    print(f"\n==== {label}: ay bilgisi olmayan satır: {nomonth}")
    for g in codes:
        months = per.get(g, {})
        if not months:
            print(f"  {g} {names[g]:15s}: HİÇ VERİ YOK")
            continue
        ks = sorted(months)
        y26 = [m for (y, m) in ks if y == 2026]
        y25 = [m for (y, m) in ks if y == 2025]
        print(f"  {g} {names[g]:15s}: {ks[0]} → {ks[-1]} | 2025 ayları {y25} | 2026 ayları {y26} | satır {sum(v[0] for v in months.values())}")
    return per

dbper = summarize(db, "VERİTABANI")

# ---- 2) Kaynak: aynı sorgu (scraper'ın kendisi)
src = Q.fetch_trade_stats(codes)
print("\nKAYNAK kayıt sayısı:", len(src))
srcper = summarize(src, "KAYNAK (TÜİK)")

# ---- 3) Ay ay fark
diff = []
for g in codes:
    for k in sorted(set(dbper.get(g, {})) | set(srcper.get(g, {}))):
        a = dbper.get(g, {}).get(k, [0, 0.0]); b = srcper.get(g, {}).get(k, [0, 0.0])
        if a[0] != b[0] or abs(a[1] - b[1]) > 1:
            diff.append((g, k, a, b))
print("\nDB ↔ KAYNAK farklı (gtip, dönem) sayısı:", len(diff))
for d in diff[:30]:
    print("   ", d)

# ---- 4) TÜİK uygulamasındaki en son dönem (tüm ürünler)
with sync_playwright() as pw:
    b = pw.chromium.launch(headless=True)
    pg = b.new_page()
    pg.add_init_script(Q._INIT_SCRIPT)
    pg.goto(Q.MASHUP_URL, wait_until="networkidle", timeout=90_000)
    pg.wait_for_function("(a) => Object.keys(window.__qlikSockets || {}).some(k => k.indexOf(a) !== -1)", arg=Q.APP_ID, timeout=90_000)
    doc = Q._call(pg, "OpenDoc", [Q.APP_ID, "", "", "", False], req_id=91_001)["result"]["qReturn"]["qHandle"]
    hc = Q._call(pg, "CreateSessionObject", [{"qInfo": {"qType": "probe"}, "qHyperCubeDef": {
        "qDimensions": [{"qDef": {"qFieldDefs": ["YIL"]}}, {"qDef": {"qFieldDefs": ["AY"]}}],
        "qMeasures": [{"qDef": {"qDef": "Sum(DOLAR)"}}], "qInitialDataFetch": []}}], handle=doc, req_id=91_002)["result"]["qReturn"]["qHandle"]
    lay = Q._call(pg, "GetLayout", [], handle=hc, req_id=91_003)["result"]["qLayout"]["qHyperCube"]
    n = lay["qSize"]["qcy"]
    data = Q._call(pg, "GetHyperCubeData", ["/qHyperCubeDef", [{"qLeft": 0, "qTop": 0, "qWidth": 3, "qHeight": min(n, 500)}]], handle=hc, req_id=91_004)
    mat = data["result"]["qDataPages"][0]["qMatrix"]
    periods = sorted((r[0]["qText"], r[1]["qText"], r[2].get("qNum")) for r in mat)
    print("\nTÜİK uygulamasındaki son 6 dönem (tüm ürünler toplamı, $):", periods[-6:])
    b.close()
