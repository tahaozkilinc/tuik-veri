"""Geçici: canlı sitede TÜİK ürün grupları + Ayçiçek Küspesi doğrulaması."""
from playwright.sync_api import sync_playwright

URL = "https://tahaozkilinc.github.io/tuik-veri/"
with sync_playwright() as p:
    b = p.chromium.launch(); pg = b.new_page(viewport={"width": 1366, "height": 1000})
    errs = []
    pg.on("pageerror", lambda e: errs.append(str(e)[:200]))
    pg.on("console", lambda m: errs.append(m.text[:200]) if m.type == "error" else None)
    pg.goto(URL, wait_until="domcontentloaded", timeout=90000)
    pg.wait_for_function("document.querySelectorAll('#kpi-row .stat-tile').length > 0", timeout=60000)
    chips = lambda sel: pg.eval_on_selector_all(sel + " .chip", "els => els.map(e => e.textContent.trim() + (e.classList.contains('active') ? '*' : ''))")
    KPI = "els => els.map(e => e.innerText.split(String.fromCharCode(10)).join(' = '))"
    print("Açılış gruplar:", chips("#product-group-chips"), "| ürünler:", chips("#product-chips"))
    pg.click("#product-group-chips .chip:nth-child(3)"); pg.wait_for_timeout(500)
    print("AYÇİÇEK ürünler:", chips("#product-chips"))
    pg.click("#product-chips .chip:nth-child(4)"); pg.click("#product-chips .chip:nth-child(1)"); pg.wait_for_timeout(500)
    print("Sadece küspe:", chips("#product-chips"))
    pg.click("#flow-filter .seg[data-value='all']"); pg.wait_for_timeout(500)
    print("Küspe KPI (bu yıl, tüm yönler):", pg.eval_on_selector_all("#kpi-row .stat-tile", KPI))
    pg.click("#period-presets .seg[data-preset='all']"); pg.wait_for_timeout(500)
    print("Küspe KPI (tüm zamanlar):", pg.eval_on_selector_all("#kpi-row .stat-tile", KPI))
    print("Tablo ilk 3 satır:", pg.eval_on_selector_all("table tbody tr", "els => els.slice(0,3).map(r => r.innerText.split(String.fromCharCode(9)).join(' | '))"))
    pg.click("#product-group-chips .chip:nth-child(2)"); pg.wait_for_timeout(300)
    print("SOYA ürünler:", chips("#product-chips"))
    print("HATALAR:", errs)
    b.close()
