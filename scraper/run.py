"""Günlük scrape işini uçtan uca çalıştıran CLI giriş noktası.

Kullanım:
    python -m scraper.run

Not: Qlik Engine hypercube sorgusu config'teki tüm GTİP kodları için
ülke/yıl/yön kırılımındaki veriyi TEK seferde çeker (yıl aralığı ayrıca
belirtilmez — veri modelinde ne varsa gelir).
"""

from __future__ import annotations

import sys
import time
from datetime import date
from pathlib import Path

import yaml

from loader.supabase_loader import (
    finish_run,
    get_client,
    replace_trade_stats,
    save_daily_report,
    start_run,
)
from reports.daily_report import build_report
from scraper.qlik_client import QlikClientError, fetch_trade_stats

CONFIG_PATH = Path(__file__).resolve().parent.parent / "config" / "targets.yaml"


def load_config() -> dict:
    with open(CONFIG_PATH, encoding="utf-8") as f:
        return yaml.safe_load(f)


def _digits(code: str) -> str:
    return "".join(ch for ch in code if ch.isdigit())


def build_code_map(entries: list[dict]) -> tuple[list[str], dict[str, str]]:
    """(ana kodlar, sorgu kodu -> ana kod). config'te `aliases` verilen
    kodlar (TÜİK'in sonradan böldüğü/değiştirdiği GTİP'ler) de sorgulanır
    ama ana kodun altında yazılır."""
    canonical: list[str] = []
    to_canon: dict[str, str] = {}
    for e in entries:
        if not e.get("code"):
            continue
        c = _digits(e["code"])
        canonical.append(c)
        to_canon[c] = c
        for a in e.get("aliases") or []:
            to_canon[_digits(a)] = c
    return canonical, to_canon


def merge_aliases(records: list[dict], to_canon: dict[str, str]) -> list[dict]:
    """Alias kodlu satırları ana koda çevirir; aynı (yıl, ay, yön, kod,
    liman, ülke) anahtarına düşen satırların değer/miktarı toplanır
    (örn. aynı ay aynı ülkeye hem degum hem degum-hariç ham mısır yağı)."""
    out: dict[tuple, dict] = {}
    for r in records:
        canon = to_canon.get(r["gtip_code"], r["gtip_code"])
        key = (r["period_year"], r["period_month"], r["flow"], canon, r.get("port_code"), r["country_code"])
        if key not in out:
            out[key] = dict(r, gtip_code=canon)
            continue
        e = out[key]
        for f in ("value_usd", "weight_kg"):
            if r.get(f) is not None:
                e[f] = (e.get(f) or 0) + r[f]
    return list(out.values())


# TÜİK sitesi ara sıra geç açılıyor/yanıt vermiyor (28 Kasım'da sayfa
# açılışı zaman aşımına uğradı). Tüm çekim birkaç kez denenir.
FETCH_WAITS = (0, 30, 90)


def fetch_with_retry(codes: list[str]) -> list[dict]:
    from playwright.sync_api import Error as PlaywrightError

    last: Exception | None = None
    for wait in FETCH_WAITS:
        if wait:
            print(f"Tekrar denenecek ({wait} sn sonra): {last}")
            time.sleep(wait)
        try:
            return fetch_trade_stats(codes)
        except (QlikClientError, PlaywrightError) as exc:
            last = exc
    raise QlikClientError(f"TÜİK verisi {len(FETCH_WAITS)} denemede çekilemedi: {last}")


def main() -> int:
    config = load_config()
    gtip_entries = config.get("gtip_codes") or []
    canonical, to_canon = build_code_map(gtip_entries)
    query_codes = list(to_canon)
    print(f"{len(canonical)} ürün ({len(query_codes)} GTİP kodu) için veri çekilecek: {query_codes}")

    client = get_client()
    run_id = start_run(client)

    try:
        try:
            raw = fetch_with_retry(query_codes)
        except QlikClientError as exc:
            # Kaynak geçici olarak erişilemez: veritabanındaki (önceki günün
            # tam) veri olduğu gibi kalır, görev düşmez — ertesi günün
            # çalışması kaynağın tamamını yeniden çeker.
            finish_run(client, run_id, status="failed", error_message=str(exc)[:2000])
            print(f"UYARI: {exc} — veritabanındaki veri değiştirilmedi.")
            return 0
        records = merge_aliases(raw, to_canon)
        print(f"Kaynaktan {len(raw)} satır geldi; kod birleştirme sonrası {len(records)} satır.")
        rows_written = replace_trade_stats(client, canonical, records) if records else 0
        print(f"{rows_written} satır yazıldı (eski satırlar silinip yenilendi).")

        report_md = build_report(client, date.today().year)
        save_daily_report(client, date.today().isoformat(), report_md)
        print(report_md)

        finish_run(client, run_id, status="success", rows_upserted=rows_written)
        return 0

    except Exception as exc:  # noqa: BLE001
        finish_run(client, run_id, status="failed", error_message=str(exc))
        raise


if __name__ == "__main__":
    raise SystemExit(main())
