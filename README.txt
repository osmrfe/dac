MARKET DESK V8 – NQ / ES FUTURES
================================

JAVÍTÁS A V8-BAN
----------------
A V7 az RSI, MACD vagy ATR indikátorok létrehozásakor a pane.setVisible() metódust
hívta. Ez nem érhető el minden Lightweight Charts v5 buildben, ezért a program
most az inaktív indikátorpaneleket eltávolítja, és csak bekapcsoláskor hozza létre.
A láthatóság kezeléséhez így nem használ pane.setVisible() hívást.

INDÍTÁS WINDOWS ALATT
---------------------
1. A teljes ZIP-et csomagold ki egy új mappába.
2. Telepíts Python 3.10 vagy újabb verziót, ha még nincs telepítve.
3. Indítsd el a start_windows.bat fájlt.
4. Várd meg a „Szerver működik” és „Egészségellenőrzés: sikeres” üzenetet.
5. A böngésző az indító által kiírt 127.0.0.1 címen nyílik meg.
6. A fekete szerverablakot hagyd nyitva használat közben.

KÖZVETLEN MEGNYITÁS
-------------------
Az index.html közvetlenül is megnyitható Chrome-ban/Edge-ben. Ilyenkor a chart
böngészős DEMÓ adatokkal működik. A demo szintetikus árfolyam, nem valós NQ/ES adat.

FUNKCIÓK
--------
- NQ és ES instrumentumválasztó, több idősík, zoom és visszagörgetés.
- EMA 20/50, VWAP, Bollinger Bands, RSI, MACD és ATR.
- Soma szereti: Asia/London High-Low, PDH/PDL, NWOG, Daily High-Low, PWH/PWL.
- Rajzeszközök, Fibonacci, visszajátszás, riasztások és munkaterület export/import.
- Inaktív RSI/MACD/ATR panelek biztonságos eltávolítása; bekapcsoláskor újralétrehozás.

ADATFORRÁS
----------
A program Yahoo Finance adatlekérést és jól láthatóan jelölt DEMÓ tartalékot használ.
A Yahoo nem garantál valós idejű CME-adatot. A valós CME futures adat külön adatjogosultságot
és megfelelő szolgáltatót igényelhet. A DEMÓ adat kereskedéshez nem használható.

Market Desk V8
