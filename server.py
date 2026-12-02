from __future__ import annotations

import json
import logging
import math
import os
import random
import time
from datetime import datetime, timedelta, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, quote, urlencode, urlparse
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

BASE_DIR = Path(__file__).resolve().parent
CACHE_DIR = BASE_DIR / "data_cache"
CACHE_DIR.mkdir(exist_ok=True)
HOST = "127.0.0.1"
PORT = int(os.environ.get("MARKET_DESK_PORT", "8766"))
CACHE: dict[tuple[str, str], tuple[float, list[dict]]] = {}
CACHE_TTL_SECONDS = 45
NY = ZoneInfo("America/New_York")
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

logging.basicConfig(level=logging.INFO, format="[%(asctime)s] %(message)s", datefmt="%H:%M:%S")

INTERVAL_CONFIG = {
    "1m": ("1m", "5d"),
    "5m": ("5m", "30d"),
    "15m": ("15m", "60d"),
    "30m": ("30m", "60d"),
    "1h": ("60m", "90d"),
    "4h": ("60m", "90d"),
    "1d": ("1d", "2y"),
    "1w": ("1wk", "5y"),
}


def clean_rows(rows: list[dict]) -> list[dict]:
    clean: list[dict] = []
    seen: set[int] = set()
    for row in rows:
        try:
            stamp = int(row["time"])
            if stamp in seen:
                continue
            values = [float(row[k]) for k in ("open", "high", "low", "close")]
            if not all(math.isfinite(v) for v in values):
                continue
            if values[1] < max(values[0], values[3]) or values[2] > min(values[0], values[3]):
                continue
            seen.add(stamp)
            clean.append({
                "time": stamp,
                "open": values[0], "high": values[1], "low": values[2], "close": values[3],
                "volume": max(0, int(row.get("volume", 0) or 0)),
            })
        except (KeyError, TypeError, ValueError, OverflowError):
            continue
    clean.sort(key=lambda x: x["time"])
    return clean


def cache_path(symbol: str, interval: str, period: str) -> Path:
    safe_symbol = symbol.replace("=", "_").replace("^", "")
    return CACHE_DIR / f"{safe_symbol}_{interval}_{period}.json"


def save_disk_cache(symbol: str, interval: str, period: str, rows: list[dict]) -> None:
    path = cache_path(symbol, interval, period)
    try:
        path.write_text(json.dumps({"savedAt": int(time.time()), "rows": rows}, separators=(",", ":")), encoding="utf-8")
    except OSError:
        logging.warning("Nem sikerült a gyorsítótár mentése: %s", path.name)


def read_disk_cache(symbol: str, interval: str, period: str) -> tuple[list[dict], int] | None:
    path = cache_path(symbol, interval, period)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        rows = clean_rows(data.get("rows", []))
        saved_at = int(data.get("savedAt", 0))
        if rows and saved_at:
            return rows, saved_at
    except (OSError, ValueError, TypeError, json.JSONDecodeError):
        return None
    return None


def fetch_yahoo_direct(symbol: str, interval: str, period: str) -> list[dict]:
    """Use Yahoo's public chart endpoint directly, trying both query hosts.

    This bypasses yfinance's extra cookie/crumb bootstrap round trips. Yahoo can
    still rate-limit or withhold futures data, so callers must handle failure.
    """
    errors: list[str] = []
    encoded_symbol = quote(symbol, safe="")
    params = urlencode({
        "range": period,
        "interval": interval,
        "includePrePost": "true",
        "events": "div,splits",
    })
    for host in ("query1.finance.yahoo.com", "query2.finance.yahoo.com"):
        url = f"https://{host}/v8/finance/chart/{encoded_symbol}?{params}"
        request = Request(url, headers={
            "User-Agent": UA,
            "Accept": "application/json,text/plain,*/*",
            "Accept-Language": "en-US,en;q=0.9",
            "Cache-Control": "no-cache",
        })
        try:
            with urlopen(request, timeout=16) as response:
                raw = response.read()
            payload = json.loads(raw.decode("utf-8"))
            chart = payload.get("chart") or {}
            if chart.get("error"):
                error = chart["error"] or {}
                description = error.get("description") or error.get("code") or "Yahoo chart API hiba"
                errors.append(f"{host}: {description}")
                continue
            result_list = chart.get("result") or []
            if not result_list:
                errors.append(f"{host}: üres chart result")
                continue
            result = result_list[0]
            timestamps = result.get("timestamp") or []
            quote_list = ((result.get("indicators") or {}).get("quote") or [])
            if not timestamps or not quote_list:
                errors.append(f"{host}: nem érkezett OHLC adat")
                continue
            quote_data = quote_list[0]
            opens = quote_data.get("open") or []
            highs = quote_data.get("high") or []
            lows = quote_data.get("low") or []
            closes = quote_data.get("close") or []
            volumes = quote_data.get("volume") or []
            rows = []
            for i, stamp in enumerate(timestamps):
                try:
                    rows.append({
                        "time": int(stamp), "open": opens[i], "high": highs[i],
                        "low": lows[i], "close": closes[i], "volume": volumes[i] if i < len(volumes) else 0,
                    })
                except (IndexError, TypeError, ValueError):
                    continue
            rows = clean_rows(rows)
            if rows:
                return rows
            errors.append(f"{host}: nincs érvényes gyertya")
        except HTTPError as exc:
            detail = "429 – túl sok kérés" if exc.code == 429 else f"HTTP {exc.code}"
            errors.append(f"{host}: {detail}")
        except URLError as exc:
            errors.append(f"{host}: hálózati hiba ({exc.reason})")
        except TimeoutError:
            errors.append(f"{host}: időtúllépés")
        except (json.JSONDecodeError, OSError, ValueError) as exc:
            errors.append(f"{host}: {type(exc).__name__}: {exc}")
    raise RuntimeError("Yahoo Finance nem adott vissza adatot. " + " | ".join(errors))


def fetch_yahoo_bars(symbol: str, interval: str, period: str) -> tuple[list[dict], bool, str]:
    key = (symbol, interval, period)
    now = time.time()
    cached = CACHE.get(key)
    if cached and now - cached[0] < CACHE_TTL_SECONDS:
        return cached[1], False, "Yahoo Finance (memória cache)"

    direct_error = ""
    try:
        rows = fetch_yahoo_direct(symbol, interval, period)
        CACHE[key] = (now, rows)
        save_disk_cache(symbol, interval, period, rows)
        return rows, False, "Yahoo Finance Chart API"
    except Exception as exc:  # noqa: BLE001 - provider errors are shown in the UI
        direct_error = str(exc)
        logging.warning("Yahoo direct API hiba %s %s: %s", symbol, interval, direct_error)

    # yfinance performs Yahoo's cookie/crumb negotiation. This is slower than
    # the direct chart endpoint, but can work when Yahoo blocks unauthenticated
    # requests from a particular network.
    try:
        import yfinance as yf
        frame = yf.Ticker(symbol).history(
            period=period, interval=interval, auto_adjust=False,
            prepost=True, repair=True
        )
        rows = []
        if frame is not None and not frame.empty:
            for stamp, row in frame.iterrows():
                try:
                    dt = stamp
                    if getattr(dt, "tzinfo", None) is None:
                        dt = dt.replace(tzinfo=timezone.utc)
                    volume = row.get("Volume", 0)
                    if volume is None or (isinstance(volume, float) and not math.isfinite(volume)):
                        volume = 0
                    rows.append({
                        "time": int(dt.timestamp()), "open": row.get("Open"),
                        "high": row.get("High"), "low": row.get("Low"),
                        "close": row.get("Close"), "volume": int(volume or 0),
                    })
                except (TypeError, ValueError, OverflowError):
                    continue
        rows = clean_rows(rows)
        if rows:
            CACHE[key] = (now, rows)
            save_disk_cache(symbol, interval, period, rows)
            return rows, False, "Yahoo Finance (yfinance fallback)"
        raise RuntimeError("yfinance üres adatsort adott vissza")
    except Exception as exc:  # noqa: BLE001
        fallback_error = f"yfinance: {type(exc).__name__}: {exc}"
        logging.warning("Yahoo yfinance fallback hiba %s %s: %s", symbol, interval, fallback_error)
        direct_error = f"{direct_error} | {fallback_error}"

    # Keep an earlier successful download available rather than turning a brief
    # provider outage into a blank chart. The response is clearly marked stale.
    disk = read_disk_cache(symbol, interval, period)
    if disk:
        rows, saved_at = disk
        # Do not place stale disk data in the fresh in-memory cache. Each
        # refresh must retry the provider and keep the response marked stale.
        age_minutes = max(1, int((now - saved_at) / 60))
        return rows, True, f"Yahoo Finance gyorsítótár ({age_minutes} perce frissült)"

    raise RuntimeError(direct_error or "Ismeretlen Yahoo Finance adatkapcsolati hiba")


def aggregate_bars(rows: list[dict], timeframe_seconds: int, weekly: bool = False) -> list[dict]:
    """Aggregate smaller OHLC bars into larger intervals using epoch buckets."""
    if not rows:
        return []
    groups: dict[int, list[dict]] = {}
    for row in rows:
        if weekly:
            dt = datetime.fromtimestamp(row["time"], timezone.utc)
            weekday = dt.weekday()
            monday = (dt - timedelta(days=weekday)).date()
            key_dt = datetime(monday.year, monday.month, monday.day, tzinfo=timezone.utc)
            key = int(key_dt.timestamp())
        else:
            key = (int(row["time"]) // timeframe_seconds) * timeframe_seconds
        groups.setdefault(key, []).append(row)
    output = []
    for key in sorted(groups):
        chunk = groups[key]
        output.append({
            "time": key,
            "open": chunk[0]["open"],
            "high": max(x["high"] for x in chunk),
            "low": min(x["low"] for x in chunk),
            "close": chunk[-1]["close"],
            "volume": sum(x.get("volume", 0) for x in chunk),
        })
    return output


def get_chart_data(symbol: str, interval: str) -> dict:
    if interval not in INTERVAL_CONFIG:
        raise RuntimeError("Nem támogatott idősík.")
    yahoo_interval, period = INTERVAL_CONFIG[interval]
    selected, stale, provider = fetch_yahoo_bars(symbol, yahoo_interval, period)
    bars = aggregate_bars(selected, 4 * 60 * 60) if interval == "4h" else selected

    if interval == "5m":
        analysis_bars = bars
        analysis_stale = stale
    else:
        try:
            analysis_bars, analysis_stale, _ = fetch_yahoo_bars(symbol, "5m", "30d")
        except Exception as exc:  # keep the primary chart usable if auxiliary session data is unavailable
            logging.warning("Kiegészítő 5m elemzőadat nem érhető el (%s %s): %s", symbol, interval, exc)
            analysis_bars, analysis_stale = bars, stale
    return {
        "symbol": symbol,
        "interval": interval,
        "bars": bars,
        "analysisBars": analysis_bars,
        "provider": provider,
        "staleData": bool(stale or analysis_stale),
        "isDemo": False,
        "note": "Yahoo Finance futures adat; CME valós idejű adatjogosultságot nem garantál.",
        "serverTime": int(time.time()),
    }


def demo_base_bars(symbol: str, hours: int = 30 * 24) -> list[dict]:
    """Generate synthetic bars for UI testing only. Never presented as live data."""
    rng = random.Random(2102 if symbol == "NQ=F" else 4202)
    base = 20500.0 if symbol == "NQ=F" else 5900.0
    step = 5 * 60
    now = int(time.time())
    start = now - hours * 3600
    start -= start % step
    rows: list[dict] = []
    price = base
    stamp = start
    while stamp <= now:
        dt = datetime.fromtimestamp(stamp, NY)
        # Futures closed: Friday 17:00 through Sunday 18:00; daily 17:00-18:00.
        weekday = dt.weekday()
        if not (weekday == 5 or (weekday == 6 and dt.hour < 18) or (weekday in range(0, 5) and dt.hour == 17) or (weekday == 4 and dt.hour >= 17)):
            drift = math.sin(stamp / 165000.0) * (1.7 if symbol == "NQ=F" else 0.55)
            noise = rng.gauss(0, 5.2 if symbol == "NQ=F" else 1.8)
            open_price = price
            close = max(1.0, open_price + drift + noise)
            wick = abs(rng.gauss(0, 2.8 if symbol == "NQ=F" else 0.95))
            high = max(open_price, close) + wick
            low = min(open_price, close) - wick * rng.uniform(0.7, 1.35)
            rows.append({
                "time": stamp, "open": round(open_price, 2), "high": round(high, 2),
                "low": round(low, 2), "close": round(close, 2), "volume": rng.randint(30, 1900),
            })
            price = close
        stamp += step
    return rows


def demo_chart_data(symbol: str, interval: str) -> dict:
    base = demo_base_bars(symbol)
    if interval == "5m":
        visible = base
    elif interval == "1m":
        # Build a separate recent 1-minute demonstration sequence.
        rng = random.Random(111 if symbol == "NQ=F" else 222)
        recent = base[-1100:]
        visible = []
        for bar in recent:
            price = bar["open"]
            for part in range(5):
                s = bar["time"] + part * 60
                move = rng.gauss(0, 1.5 if symbol == "NQ=F" else 0.5)
                close = price + move
                visible.append({"time": s, "open": price, "high": max(price, close) + abs(move) * 0.4,
                                "low": min(price, close) - abs(move) * 0.4, "close": close,
                                "volume": max(1, bar["volume"] // 5)})
                price = close
        visible = visible[-1200:]
    elif interval == "15m":
        visible = aggregate_bars(base, 15 * 60)
    elif interval == "30m":
        visible = aggregate_bars(base, 30 * 60)
    elif interval == "1h":
        visible = aggregate_bars(base, 60 * 60)
    elif interval == "4h":
        visible = aggregate_bars(base, 4 * 60 * 60)
    elif interval == "1d":
        visible = aggregate_bars(base, 24 * 60 * 60)
    else:
        visible = aggregate_bars(base, 7 * 24 * 60 * 60, weekly=True)
    if interval == "1m":
        analysis = base
    else:
        analysis = base
    return {
        "symbol": symbol, "interval": interval, "bars": visible,
        "analysisBars": analysis, "provider": "Helyi DEMÓ-adat (szintetikus, nem piaci árfolyam)",
        "staleData": False, "isDemo": True,
        "note": "A demo gyertyák kizárólag a felület és az eszközök kipróbálására készültek. Kereskedési döntéshez tilos használni.",
        "serverTime": int(time.time()),
    }


class Handler(SimpleHTTPRequestHandler):
    server_version = "MarketDesk/8.0"

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(BASE_DIR), **kwargs)

    def end_headers(self) -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        super().end_headers()

    def log_message(self, fmt: str, *args) -> None:
        logging.info(fmt % args)

    def end_headers(self) -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        super().end_headers()

    def send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def read_json(self) -> dict:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > 64_000:
            raise ValueError("Hiányzó vagy túl nagy kérés.")
        return json.loads(self.rfile.read(length).decode("utf-8"))

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        if parsed.path == "/api/health":
            self.send_json(200, {"ok": True, "service": "Market Desk local data service", "version": "8.0", "port": PORT})
            return
        if parsed.path in ("/api/bars", "/api/demo-bars"):
            query = parse_qs(parsed.query)
            symbol = query.get("symbol", [""])[0]
            interval = query.get("interval", ["5m"])[0]
            if symbol not in {"NQ=F", "ES=F"}:
                self.send_json(400, {"error": "Csak NQ=F és ES=F instrumentum engedélyezett."})
                return
            if interval not in INTERVAL_CONFIG:
                self.send_json(400, {"error": "Nem támogatott idősík."})
                return
            if parsed.path == "/api/demo-bars":
                self.send_json(200, demo_chart_data(symbol, interval))
                return
            try:
                payload = get_chart_data(symbol, interval)
                self.send_json(200, payload)
            except Exception as exc:  # noqa: BLE001
                logging.exception("Data request failed for %s %s", symbol, interval)
                self.send_json(502, {
                    "error": str(exc),
                    "hint": "A Yahoo Finance nem küldött OHLC gyertyákat. Próbáld a Frissítés gombot, vagy ellenőrizd a szolgáltató elérhetőségét.",
                    "provider": "Yahoo Finance Chart API",
                })
            return
        super().do_GET()

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        if parsed.path == "/api/telegram/send":
            try:
                payload = self.read_json()
                token = str(payload.get("token", "")).strip()
                chat_id = str(payload.get("chatId", "")).strip()
                message = str(payload.get("message", "Market Desk értesítés")).strip()
                if not token or ":" not in token or not chat_id or not message:
                    self.send_json(400, {"ok": False, "error": "Add meg a Telegram bot tokenjét és a chat ID-t."})
                    return
                if len(message) > 3500:
                    message = message[:3500]
                url = f"https://api.telegram.org/bot{token}/sendMessage"
                body = json.dumps({"chat_id": chat_id, "text": message, "disable_web_page_preview": True}).encode("utf-8")
                req = Request(url, data=body, headers={"Content-Type": "application/json", "User-Agent": UA}, method="POST")
                with urlopen(req, timeout=12) as response:
                    result = json.loads(response.read().decode("utf-8"))
                if not result.get("ok"):
                    raise RuntimeError((result.get("description") or "Telegram API hiba")[:300])
                self.send_json(200, {"ok": True, "message": "Telegram üzenet elküldve."})
            except Exception as exc:  # noqa: BLE001
                self.send_json(502, {"ok": False, "error": str(exc)})
            return
        self.send_json(404, {"error": "Ismeretlen API útvonal."})


def main() -> None:
    try:
        server = ThreadingHTTPServer((HOST, PORT), Handler)
    except OSError as exc:
        logging.error("Nem tudtam elindítani a helyi szervert a %s porton: %s", PORT, exc)
        logging.error("Zárd be a Market Desk korábbi példányát, majd indítsd újra a start_windows.bat fájlt.")
        input("Nyomj Entert a kilépéshez...")
        return
    server.daemon_threads = True
    logging.info("Market Desk V8 fut: http://%s:%s", HOST, PORT)
    logging.info("Adatforrás: Yahoo Finance Chart API (query1 / query2 fallback)")
    logging.info("Leállítás: Ctrl+C")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        logging.info("Market Desk leállítva.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
