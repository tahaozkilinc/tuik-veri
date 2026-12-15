"""Geçici: canlı sitede TÜİK sekmesini açıp hataları ve görünen içeriği raporlar."""
from playwright.sync_api import sync_playwright

URL = "https://tahaozkilinc.github.io/tuik-veri/"
with sync_playwright() as p:
    b = p.chromium.launch()
    pg = b.new_page(viewport={"width": 1366, "height": 1000})
    errors, failed, slow = [], [], []
    pg.on("pageerror", lambda e: errors.append("pageerror: " + str(e)[:300]))
    pg.on("console", lambda m: errors.append("console." + m.type + ": " + m.text[:300]) if m.type in ("error", "warning") else None)
    pg.on("requestfailed", lambda r: failed.append(f"FAILED {r.url[:160]} {r.failure}"))
    pg.on("response", lambda r: failed.append(f"HTTP {r.status} {r.url[:200]}") if r.status >= 400 else None)
    pg.goto(URL, wait_until="domcontentloaded", timeout=90000)
    KPI_JS = "els => els.map(e => e.innerText.split(String.fromCharCode(10)).join(' = '))"
    waited = 0
    for t in (3, 10, 25, 45):
        pg.wait_for_timeout((t - waited) * 1000); waited = t
        status = pg.text_content("#status-text")
        kpis = pg.eval_on_selector_all("#kpi-row .stat-tile", KPI_JS)
        print(f"t={t}s durum: {status!r} | KPI: {kpis}")
    print("Aktif sekme:", pg.eval_on_selector_all(".tab.active", "els => els.map(e => e.textContent)"))
    print("Ürün çipleri:", pg.eval_on_selector_all("#tuik-panel .chip, #product-chips .chip", "els => els.map(e => e.textContent + (e.classList.contains('active')?'*':''))")[:20])
    print("Tablo satırı:", pg.eval_on_selector_all("table tbody tr", "els => els.length"))
    print("Grafik path sayısı:", pg.eval_on_selector_all("svg.chart path", "els => els.length"))
    txt = pg.inner_text("body")
    for kw in ["Veri çekilemedi", "hata", "Hata", "Error", "yükleniyor", "Yükleniyor"]:
        if kw in txt:
            i = txt.find(kw); print(f"SAYFADA '{kw}':", txt[max(0, i - 120): i + 160].replace("\n", " | "))
    pg.screenshot(path="tuik_live.png", full_page=False)
    print("HATALAR:", errors[:20])
    print("BAŞARISIZ İSTEKLER:", failed[:20])
    b.close()
