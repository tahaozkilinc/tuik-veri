"""Geçici: ilk ziyaret senaryoları — yavaş ağ, yükleme sırasında hızlı tıklama,
istekleri ara sıra düşen ağ. Hataları ve takılı kalan panelleri raporlar."""
import asyncio, random, time
from playwright.async_api import async_playwright

URL = "https://tahaozkilinc.github.io/tuik-veri/"
SUBTABS = ["summary", "turib", "uztb", "ktb", "gtb", "ptb", "etb", "edtb", "ctb"]
BADGES = {"TÜİK": "#status-text", "Özet": "#exchange-summary-asof-badge", "TÜRİB": "#turib-asof-badge", "UZTB": "#uztb-asof-badge",
          "KTB": "#ktb-asof-badge", "GTB": "#gtb-asof-badge", "PTB": "#ptb-asof-badge", "ETB": "#etb-asof-badge",
          "EDTB": "#edtb-asof-badge", "ÇTB": "#ctb-asof-badge", "WASDE": "#wasde-release-badge"}

async def run(browser, name, slow=False, impatient=False, drop=0.0, seed=1):
    rnd = random.Random(seed)
    ctx = await browser.new_context(viewport={"width": 1366, "height": 900})
    pg = await ctx.new_page()
    errs, reqs, dropped = [], [0], [0]
    pg.on("pageerror", lambda e: errs.append("pageerror: " + str(e)[:160]))
    pg.on("console", lambda m: errs.append("console: " + m.text[:160]) if m.type == "error" else None)
    if slow:
        cdp = await ctx.new_cdp_session(pg)
        await cdp.send("Network.enable")
        await cdp.send("Network.emulateNetworkConditions", {"offline": False, "latency": 250, "downloadThroughput": 600_000, "uploadThroughput": 150_000})
    async def route(r):
        if "supabase.co" in r.request.url:
            reqs[0] += 1
            if drop and rnd.random() < drop:
                dropped[0] += 1
                return await r.abort("connectionreset")
        await r.continue_()
    await pg.route("**/*", route)
    t0 = time.time()
    await pg.goto(URL, wait_until="domcontentloaded", timeout=120000)
    if impatient:
        # sabırsız kullanıcı: veri yüklenirken sekmeler arasında hızlı gezinir, dil değiştirir
        seq = ["#tab-exchange", "#subtab-ktb", "#subtab-etb", "#tab-tuik", "#tab-exchange", "#subtab-summary",
               "button.seg[data-lang='en']", "#subtab-turib", "#tab-wasde", "button.seg[data-lang='tr']", "#tab-esr", "#tab-tuik"]
        for s in seq:
            try: await pg.click(s, timeout=5000)
            except Exception as e: errs.append(f"tıklanamadı {s}: {str(e)[:80]}")
            await pg.wait_for_timeout(350)
    else:
        await pg.wait_for_timeout(4000)
    # her paneli ziyaret edip yüklenmesini bekle
    await pg.click("#tab-tuik"); await pg.wait_for_timeout(25000 if slow else 8000)
    await pg.click("#tab-exchange")
    for s in SUBTABS:
        await pg.click(f"#subtab-{s}"); await pg.wait_for_timeout(15000 if slow else 4000)
    await pg.click("#tab-wasde"); await pg.wait_for_timeout(10000 if slow else 4000)
    states = {}
    for k, sel in BADGES.items():
        try: states[k] = (await pg.text_content(sel) or "").strip()[:40]
        except Exception: states[k] = "?"
    bad = {k: v for k, v in states.items() if ("çekilemedi" in v.lower() or "yükleniyor" in v.lower() or "failed" in v.lower() or v in ("", "?"))}
    print(f"\n### {name}: {time.time()-t0:.0f} sn | supabase isteği {reqs[0]} | düşürülen {dropped[0]}")
    print("   SORUNLU PANELLER:", bad or "yok")
    print("   HATALAR:", sorted(set(errs))[:12] or "yok")
    await ctx.close()

async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch()
        await run(b, "A) yavaş ağ (250 ms gecikme, ~4.8 Mbit/s)", slow=True)
        await run(b, "B) yavaş ağ + yüklenirken hızlı tıklayan kullanıcı", slow=True, impatient=True)
        await run(b, "C) hızlı ağ + yüklenirken hızlı tıklayan kullanıcı", impatient=True)
        for i in range(3):
            await run(b, f"D{i+1}) isteklerin %2'si düşen ağ", drop=0.02, seed=10 + i)
        await b.close()

asyncio.run(main())
