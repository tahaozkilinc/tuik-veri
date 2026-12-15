"""Geçici: canlı sitede açılışta hangi isteğin ne kadar sürdüğünü ölçer."""
import time
from playwright.sync_api import sync_playwright

URL = "https://tahaozkilinc.github.io/tuik-veri/"
with sync_playwright() as p:
    b = p.chromium.launch()
    pg = b.new_page(viewport={"width": 1366, "height": 1000})
    t0 = time.time(); reqs = {}
    pg.on("request", lambda r: reqs.__setitem__(r, [time.time() - t0, None, 0]))
    def done(r):
        if r in reqs:
            reqs[r][1] = time.time() - t0
            try: reqs[r][2] = len(r.response().body()) if r.response() else 0
            except Exception: pass
    pg.on("requestfinished", done)
    pg.goto(URL, wait_until="domcontentloaded", timeout=90000)
    first_kpi = None
    while time.time() - t0 < 60:
        if pg.eval_on_selector_all("#kpi-row .stat-tile", "els => els.length") and first_kpi is None:
            first_kpi = time.time() - t0
            break
        pg.wait_for_timeout(250)
    pg.wait_for_timeout(3000)
    print(f"İlk KPI görünme süresi: {first_kpi:.1f} sn" if first_kpi else "KPI 60 sn içinde görünmedi")
    rows = sorted(reqs.items(), key=lambda kv: kv[1][0])
    sup = [(r, v) for r, v in rows if "supabase.co" in r.url]
    print(f"Toplam istek: {len(rows)}, Supabase isteği: {len(sup)}")
    by_table = {}
    for r, (s, e, n) in sup:
        tbl = r.url.split("/rest/v1/")[1].split("?")[0] if "/rest/v1/" in r.url else r.url[:60]
        d = by_table.setdefault(tbl, [999, 0, 0, 0])
        d[0] = min(d[0], s); d[1] = max(d[1], e or 0); d[2] += 1; d[3] += n
    for tbl, (s, e, k, n) in sorted(by_table.items(), key=lambda kv: kv[1][0]):
        print(f"  {tbl:22s} istek={k:3d}  başlangıç={s:5.1f}s  bitiş={e:5.1f}s  boyut={n/1e6:6.2f} MB")
    slow = sorted(((v[1] or 99) - v[0], r.url[:150]) for r, v in sup)[-5:]
    print("En yavaş 5 Supabase isteği (sn):", [(round(a, 1), u) for a, u in slow])
    b.close()
