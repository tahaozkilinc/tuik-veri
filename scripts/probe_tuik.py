"""Geçici: TÜİK düzeltmesi sonrası doğrulama (DB ↔ kaynak, Mısır Ham yıl yıl)."""
import os, sys
from collections import defaultdict
sys.path.insert(0, ".")
from supabase import create_client
from scraper import qlik_client as Q
from scraper import run as R

c = create_client(os.environ["SUPABASE_URL"], os.environ["SUPABASE_SERVICE_ROLE_KEY"])
canon, to_canon = R.build_code_map(R.load_config()["gtip_codes"])
db = []; start = 0
while True:
    part = c.table("trade_stats").select("gtip_code,period_year,period_month,flow,country_code,value_usd,weight_kg").order("id").range(start, start + 999).execute().data
    db += part
    if len(part) < 1000: break
    start += 1000
print("DB toplam satır:", len(db))
per = defaultdict(set)
for r in db: per[r["gtip_code"]].add((r["period_year"], r["period_month"]))
for g in canon:
    ks = sorted(per[g]); print(f"  {g}: {ks[0]} → {ks[-1]} | ay sayısı {len(ks)}")

raw = Q.fetch_trade_stats(list(to_canon))
src = R.merge_aliases(raw, to_canon)
print("Kaynak ham:", len(raw), "birleşik:", len(src))
def agg(rows):
    d = defaultdict(lambda: [0.0, 0.0])
    for r in rows:
        k = (r["gtip_code"], r["period_year"], r["period_month"], r["flow"])
        d[k][0] += float(r["value_usd"] or 0); d[k][1] += float(r["weight_kg"] or 0)
    return d
a, b = agg(db), agg(src)
bad = [k for k in set(a) | set(b) if abs(a[k][0] - b[k][0]) > 1 or abs(a[k][1] - b[k][1]) > 1]
print("DB ↔ kaynak farklı (kod, ay, yön):", len(bad), bad[:10])
print("\nMısır Ham yıllık (ihracat $ / ithalat $):")
y = defaultdict(lambda: [0.0, 0.0])
for r in db:
    if r["gtip_code"] == "151521900000" and r["period_year"] >= 2014:
        y[r["period_year"]][0 if r["flow"] == "export" else 1] += float(r["value_usd"] or 0)
for yr in sorted(y): print(f"   {yr}: ihracat ${y[yr][0]:,.0f}  ithalat ${y[yr][1]:,.0f}")
