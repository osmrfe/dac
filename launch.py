from __future__ import annotations

import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
PORT_START = 8766
PORT_END = 8799


def health(port: int, timeout: float = 0.45) -> dict | None:
    url = f"http://127.0.0.1:{port}/api/health"
    try:
        req = urllib.request.Request(url, headers={"Cache-Control": "no-cache"})
        with urllib.request.urlopen(req, timeout=timeout) as response:
            import json
            payload = json.loads(response.read().decode("utf-8"))
            if response.status == 200 and payload.get("service") == "Market Desk local data service":
                return payload
    except (OSError, ValueError, urllib.error.URLError):
        return None
    return None


def port_is_free(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.25)
        return sock.connect_ex(("127.0.0.1", port)) != 0


def choose_port() -> tuple[int, bool]:
    """Return (port, already_running). Prefer 8766; skip ports owned by other apps."""
    for port in range(PORT_START, PORT_END + 1):
        existing = health(port)
        if existing:
            if str(existing.get("version", "")).startswith("8."):
                return port, True
            # A previous Market Desk instance can be an older version; use another port.
            continue
        if port_is_free(port):
            return port, False
    raise RuntimeError(f"Nem található szabad port {PORT_START} és {PORT_END} között.")


def main() -> int:
    print("=" * 58)
    print(" MARKET DESK V8 – NQ / ES FUTURES")
    print("=" * 58)
    print("Helyi szerver ellenőrzése...")

    try:
        port, already_running = choose_port()
    except RuntimeError as exc:
        print(f"\nINDÍTÁSI HIBA: {exc}")
        input("\nNyomj Entert a kilépéshez...")
        return 1

    url = f"http://127.0.0.1:{port}/"
    process: subprocess.Popen | None = None

    if already_running:
        print(f"Már fut egy Market Desk V8 szerver: {url}")
    else:
        env = os.environ.copy()
        env["MARKET_DESK_PORT"] = str(port)
        print(f"Szerver indítása a {port} porton...")
        try:
            process = subprocess.Popen(
                [sys.executable, str(BASE_DIR / "server.py")],
                cwd=str(BASE_DIR),
                env=env,
            )
        except OSError as exc:
            print(f"\nNem sikerült elindítani a Python szervert: {exc}")
            input("\nEllenőrizd a Python telepítését, majd nyomj Entert...")
            return 1

        ready = False
        deadline = time.monotonic() + 18
        while time.monotonic() < deadline:
            if process.poll() is not None:
                print(f"\nA szerver leállt indítás közben (kilépési kód: {process.returncode}).")
                print("Lehetséges ok: Python-hiba vagy hozzáférési probléma.")
                input("\nNyomj Entert a kilépéshez...")
                return 1
            status = health(port)
            if status and str(status.get("version", "")).startswith("8."):
                ready = True
                break
            time.sleep(0.35)

        if not ready:
            print("\nA szerver 18 másodpercen belül nem válaszolt az egészségellenőrzésre.")
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    process.kill()
            input("\nNyomj Entert a kilépéshez...")
            return 1

    print(f"\nA szerver működik: {url}")
    print("Egészségellenőrzés: sikeres")
    print("A szerverablakot hagyd nyitva. Leállítás: Ctrl+C.")
    webbrowser.open(url)

    if already_running:
        input("\nA már futó szerver használatban marad. Nyomj Entert az indító bezárásához...")
        return 0

    try:
        assert process is not None
        process.wait()
    except KeyboardInterrupt:
        print("\nMarket Desk leállítása...")
        if process and process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=4)
            except subprocess.TimeoutExpired:
                process.kill()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
