"""Geçici: siteyi ilk kez açan bilgisayarları taklit eder (boş önbellek), tüm
sekmeleri gezer; başarısız istekleri, sunucu hata metinlerini ve ekrandaki
hata mesajlarını kaydeder."""
import asyncio, collections, json, time
from playwright.async_api import async_playwright

URL = "https://tahaozkilinc.github.io/tuik-veri/"
SUBTABS = ["summary", "turib", "uztb", "ktb", "gtb", "ptb", "etb", "edtb", "ctb"]
summary = collections.Counter()
samples = {}

async def visitor(browser, vid):
    ctx = await browser.new_context(viewport={"width": 1366, "height": 900})  # her ziyaretçi boş önbellek
    pg = await ctx.new_page()
    log = []
    async def on_resp(r):
        if r.status >= 400:
            try: body = (await r.text())[:300]
            except Exception: body = ""
            key = f"HTTP {r.status} {r.url.split('?')[0].split('/rest/v1/')[-1][:40]}"
            summary[key] += 1; samples.setdefault(key, body); log.append(key)
    pg.on("response", lambda r: asyncio.ensure_future(on_resp(r)))
    pg.on("requestfailed", lambda r: (summary.__setitem__(f"FAILED {r.failure} {r.url.split('?')[0][-40:]}", summary[f"FAILED {r.failure} {r.url.split('?')[0][-40:]}"] + 1), log.append("failed")))
    pg.on("pageerror", lambda e: (summary.__setitem__("pageerror: " + str(e)[:150], summary["pageerror: " + str(e)[:150]] + 1), log.append("pageerror")))
    pg.on("console", lambda m: (summary.__setitem__("console: " + m.text[:150], summary["console: " + m.text[:150]] + 1), log.append("console")) if m.type == "error" else None)
    t0 = time.time()
    await pg.goto(URL, wait_until="domcontentloaded", timeout=90000)
    async def ui_errors(where):
        txt = await pg.inner_text("body")
        for kw in ["Veri çekilemedi", "yüklenemedi", "Failed to fetch"]:
            if kw in txt:
                summary[f"EKRANDA '{kw}' ({where})"] += 1; log.append("ui")
    try:
        await pg.wait_for_function("document.querySelectorAll('#kpi-row .stat-tile').length > 0 || document.body.innerText.includes('Veri çekilemedi')", timeout=60000)
    except Exception:
        summary["TÜİK 60 sn içinde yüklenmedi"] += 1; log.append("timeout")
    await ui_errors("TÜİK")
    await pg.click("#tab-exchange"); await pg.wait_for_timeout(6000); await ui_errors("Borsa-Özet")
    for s in SUBTABS[1:]:
        await pg.click(f"#subtab-{s}"); await pg.wait_for_timeout(3500); await ui_errors(f"Borsa-{s}")
    await pg.click("#tab-wasde"); await pg.wait_for_timeout(5000); await ui_errors("WASDE")
    await pg.click("#tab-esr"); await pg.wait_for_timeout(5000); await ui_errors("ESR")
    print(f"ziyaretçi {vid}: {time.time()-t0:.0f} sn, sorun sayısı {len(log)}: {sorted(set(log))}")
    await ctx.close()

async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch()
        for rnd in range(3):
            await asyncio.gather(*[visitor(b, f"{rnd}-{i}") for i in range(5)])
        await b.close()
    print("\n=== ÖZET (12+ ilk ziyaret) ===")
    for k, v in summary.most_common():
        print(f"{v:4d}  {k}")
        if k in samples and samples[k]:
            print("        gövde:", samples[k].replace("\n", " ")[:300])

asyncio.run(main())
