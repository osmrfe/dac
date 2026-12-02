'use strict';

/*
 * MARKET DESK V8
 * Local-first futures chart for NQ=F / ES=F with browser-side demo fallback.
 * Yahoo Finance is the primary public data source; demo data is visibly labelled.
 * No broker credentials and no order execution are used.
 */

const MARKETS = {
  NQ: { key: 'NQ', name: 'Nasdaq 100', instrument: 'NASDAQ 100 E-mini Futures', ticker: 'NQ=F', description: 'E-mini Nasdaq-100 futures' },
  ES: { key: 'ES', name: 'S&P 500', instrument: 'S&P 500 E-mini Futures', ticker: 'ES=F', description: 'E-mini S&P 500 futures' }
};
const INTERVALS = ['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w'];
const LEVEL_NAMES = ['asia', 'london', 'pdh', 'pdl', 'nwog', 'day', 'pwh', 'pwl'];
const LEVEL_COLORS = {
  asia: '#62c7c0', london: '#bc96ff', pdh: '#e8b95f', pdl: '#df8b72',
  nwog: '#80aef2', day: '#83c68a', pwh: '#e5a5d5', pwl: '#a5b5e7'
};
const INDICATOR_NAMES = {
  ema20: 'EMA 20', ema50: 'EMA 50', vwap: 'VWAP', bb: 'Bollinger Bands',
  rsi: 'RSI 14', macd: 'MACD 12/26/9', atr: 'ATR 14'
};
const ALERT_LABELS = {
  price_above: 'Ár áttör felfelé', price_below: 'Ár áttör lefelé',
  rsi_above: 'RSI 14 fölé kerül', rsi_below: 'RSI 14 alá kerül',
  ema_bull: 'EMA 20 felfelé keresztezi EMA 50-et', ema_bear: 'EMA 20 lefelé keresztezi EMA 50-et',
  level_touch: 'Soma-szint elérése'
};
const NY_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});
const $ = (id) => document.getElementById(id);

const state = {
  market: 'NQ', interval: '5m', chartType: 'candles', candles: [], analysisBars: [],
  isDemo: false, staleData: false, provider: '', priceLines: [], rawAnalysisBars: [],
  indicators: { ema20: false, ema50: false, vwap: false, bb: false, rsi: false, macd: false, atr: false },
  session: { asiaStart: '20:00', asiaEnd: '00:00', londonStart: '02:00', londonEnd: '05:00' },
  manualLines: [], drawings: [], drawTool: 'cursor', activeDrawing: null, channelDraft: null,
  replay: { active: false, index: 0, playing: false, timer: null, speed: 1 },
  alertRules: [], telegram: { token: '', chatId: '' }
};

let chart = null;
let mainSeries = null;
let volumeSeries = null;
let overlaySeries = {};
let paneObjects = {};
let resizeObserver = null;
let refreshTimer = null;
let currentLoadId = 0;
let lastLoadedAt = null;
let currentLevels = {};
let drawingCanvas = null;
let drawingContext = null;
let drawingPointer = null;
let redrawRequested = false;
let lastAlertEvaluationKey = '';

const els = {
  clock: $('clock'), connectionPill: $('connectionPill'), connectionText: $('connectionText'),
  pageTitle: $('pageTitle'), pageSubtitle: $('pageSubtitle'), instrumentBadge: $('instrumentBadge'),
  instrumentName: $('instrumentName'), instrumentTicker: $('instrumentTicker'), lastPrice: $('lastPrice'),
  priceChange: $('priceChange'), chartHost: $('chart'), chartLoading: $('chartLoading'), chartError: $('chartError'), demoBanner: $('demoBanner'),
  chartStatus: $('chartStatus'), dataTimestamp: $('dataTimestamp'), levelList: $('levelList'), levelCount: $('levelCount'),
  somaButton: $('somaButton'), somaPanel: $('somaPanel'), refreshButton: $('refreshButton'), fitButton: $('fitButton'),
  resetZoomButton: $('resetZoomButton'), drawingCanvas: $('drawingCanvas'), replaySlider: $('replaySlider')
};

function safeStorageGet(key, fallback) {
  try { const raw = localStorage.getItem(key); return raw === null ? fallback : JSON.parse(raw); }
  catch { return fallback; }
}
function safeStorageSet(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* local storage might be disabled */ }
}
function updateClock() {
  els.clock.textContent = new Intl.DateTimeFormat('hu-HU', {
    timeZone: 'Europe/Budapest', hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).format(new Date());
}
function setConnection(status, message) {
  els.connectionPill.classList.remove('connected', 'error', 'warning');
  if (status === 'connected') els.connectionPill.classList.add('connected');
  if (status === 'error') els.connectionPill.classList.add('error');
  if (status === 'warning') els.connectionPill.classList.add('warning');
  els.connectionText.textContent = message;
}
function formatPrice(value) {
  if (!Number.isFinite(Number(value))) return '—';
  return Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function formatLocalTime(unixSeconds) {
  return new Intl.DateTimeFormat('hu-HU', { timeZone: 'Europe/Budapest', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(unixSeconds * 1000));
}
function updateMarketUI() {
  const market = MARKETS[state.market];
  els.pageTitle.innerHTML = `${market.name} <small>Futures</small>`;
  els.pageSubtitle.textContent = `${market.description} · ${state.provider || 'Yahoo Finance Chart API'}`;
  els.instrumentBadge.textContent = market.key;
  els.instrumentName.textContent = market.instrument;
  els.instrumentTicker.textContent = `Yahoo: ${market.ticker} · folyamatos kontraktus`;
  document.querySelectorAll('[data-market]').forEach((button) => {
    const active = button.dataset.market === state.market;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
}
function updateIntervalUI() {
  document.querySelectorAll('[data-interval]').forEach((button) => button.classList.toggle('active', button.dataset.interval === state.interval));
}
function getNYParts(unixSeconds) {
  const parts = Object.fromEntries(NY_FORMATTER.formatToParts(new Date(unixSeconds * 1000)).map((part) => [part.type, part.value]));
  const hour = Number(parts.hour) % 24;
  const minute = Number(parts.minute);
  return { date: `${parts.year}-${parts.month}-${parts.day}`, year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), weekday: parts.weekday, hour, minute, minutes: hour * 60 + minute };
}
function shiftDate(dateKey, days) {
  const [year, month, day] = dateKey.split('-').map(Number);
  const d = new Date(Date.UTC(year, month - 1, day + days));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}
function mondayKey(dateKey) {
  const [year, month, day] = dateKey.split('-').map(Number);
  const d = new Date(Date.UTC(year, month - 1, day));
  const weekday = d.getUTCDay();
  return shiftDate(dateKey, weekday === 0 ? -6 : 1 - weekday);
}
function groupBars(bars, keyFn) {
  const groups = new Map();
  for (const bar of bars) {
    const key = keyFn(bar);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(bar);
  }
  return groups;
}
function getTradeDate(bar) {
  const p = getNYParts(bar.time);
  return p.hour >= 18 ? shiftDate(p.date, 1) : p.date;
}
function highLow(bars) {
  if (!bars?.length) return null;
  return { high: Math.max(...bars.map((bar) => Number(bar.high))), low: Math.min(...bars.map((bar) => Number(bar.low))) };
}
function parseClock(value) {
  const match = /^(\d{2}):(\d{2})$/.exec(value || '');
  if (!match) return null;
  const hour = Number(match[1]); const minute = Number(match[2]);
  return hour > 23 || minute > 59 ? null : hour * 60 + minute;
}
function getSessionRange(bars, startValue, endValue) {
  const start = parseClock(startValue); const end = parseClock(endValue);
  if (start === null || end === null || start === end) return null;
  const groups = new Map();
  for (const bar of bars) {
    const p = getNYParts(bar.time);
    let inSession = false; let sessionDate = p.date;
    if (start < end) inSession = p.minutes >= start && p.minutes < end;
    else if (p.minutes >= start) inSession = true;
    else if (p.minutes < end) { inSession = true; sessionDate = shiftDate(p.date, -1); }
    if (!inSession) continue;
    if (!groups.has(sessionDate)) groups.set(sessionDate, []);
    groups.get(sessionDate).push(bar);
  }
  const latestDate = [...groups.keys()].sort().at(-1);
  return latestDate ? { date: latestDate, ...highLow(groups.get(latestDate)) } : null;
}
function calculateNWOG(bars) {
  const sundays = bars.filter((bar) => { const p = getNYParts(bar.time); return p.weekday === 'Sun' && p.minutes >= 18 * 60; });
  const latestSunday = sundays.at(-1);
  if (!latestSunday) return null;
  const sundayDate = getNYParts(latestSunday.time).date;
  const sunday = sundays.find((bar) => getNYParts(bar.time).date === sundayDate);
  if (!sunday) return null;
  const sundayParts = getNYParts(sunday.time);
  const fridayDate = shiftDate(sundayParts.date, -2);
  const fridayBars = bars.filter((bar) => { const p = getNYParts(bar.time); return p.date === fridayDate && p.weekday === 'Fri' && p.minutes < 17 * 60; });
  const friday = fridayBars.at(-1);
  if (!friday) return null;
  const high = Math.max(Number(friday.close), Number(sunday.open));
  const low = Math.min(Number(friday.close), Number(sunday.open));
  return { high, low, midpoint: (high + low) / 2 };
}
function calculateLevels(bars) {
  const levels = {};
  if (!Array.isArray(bars) || bars.length < 2) return levels;
  const sorted = [...bars].sort((a, b) => a.time - b.time);
  const asia = getSessionRange(sorted, state.session.asiaStart, state.session.asiaEnd);
  if (asia) levels.asia = [
    { label: 'Asia High', price: asia.high, color: LEVEL_COLORS.asia, style: 'solid' },
    { label: 'Asia Low', price: asia.low, color: LEVEL_COLORS.asia, style: 'solid' }
  ];
  const london = getSessionRange(sorted, state.session.londonStart, state.session.londonEnd);
  if (london) levels.london = [
    { label: 'London High', price: london.high, color: LEVEL_COLORS.london, style: 'solid' },
    { label: 'London Low', price: london.low, color: LEVEL_COLORS.london, style: 'solid' }
  ];
  const dailyGroups = groupBars(sorted, getTradeDate);
  const dailyKeys = [...dailyGroups.keys()].sort();
  const latestTradeDate = dailyKeys.at(-1);
  if (latestTradeDate) {
    const currentDay = highLow(dailyGroups.get(latestTradeDate));
    if (currentDay) levels.day = [
      { label: 'Daily High', price: currentDay.high, color: LEVEL_COLORS.day, style: 'dashed' },
      { label: 'Daily Low', price: currentDay.low, color: LEVEL_COLORS.day, style: 'dashed' }
    ];
    const previousDate = dailyKeys.filter((key) => key < latestTradeDate).at(-1);
    if (previousDate) {
      const previous = highLow(dailyGroups.get(previousDate));
      if (previous) {
        levels.pdh = [{ label: 'PDH', price: previous.high, color: LEVEL_COLORS.pdh, style: 'solid' }];
        levels.pdl = [{ label: 'PDL', price: previous.low, color: LEVEL_COLORS.pdl, style: 'solid' }];
      }
    }
  }
  const weeklyGroups = groupBars(sorted, (bar) => mondayKey(getTradeDate(bar)));
  const weeklyKeys = [...weeklyGroups.keys()].sort();
  const previousWeek = weeklyKeys.length > 1 ? weeklyKeys.at(-2) : null;
  if (previousWeek) {
    const previous = highLow(weeklyGroups.get(previousWeek));
    if (previous) {
      levels.pwh = [{ label: 'PWH', price: previous.high, color: LEVEL_COLORS.pwh, style: 'solid' }];
      levels.pwl = [{ label: 'PWL', price: previous.low, color: LEVEL_COLORS.pwl, style: 'solid' }];
    }
  }
  const nwog = calculateNWOG(sorted);
  if (nwog) levels.nwog = [
    { label: 'NWOG High', price: nwog.high, color: LEVEL_COLORS.nwog, style: 'dashed' },
    { label: 'NWOG CE', price: nwog.midpoint, color: LEVEL_COLORS.nwog, style: 'dotted' },
    { label: 'NWOG Low', price: nwog.low, color: LEVEL_COLORS.nwog, style: 'dashed' }
  ];
  return levels;
}

/* ---------- Indicators ---------- */
function calcEMA(bars, period, key = 'close') {
  const k = 2 / (period + 1); let ema = null;
  return bars.map((bar, index) => {
    const value = Number(bar[key]);
    ema = ema === null ? value : value * k + ema * (1 - k);
    return { time: bar.time, value: ema };
  }).filter((x) => Number.isFinite(x.value));
}
function calcSMA(values, period) {
  const output = [];
  for (let i = 0; i < values.length; i++) {
    if (i < period - 1) { output.push(null); continue; }
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += values[j];
    output.push(sum / period);
  }
  return output;
}
function calcBollinger(bars, period = 20, multiplier = 2) {
  const closes = bars.map((bar) => Number(bar.close));
  const middle = calcSMA(closes, period);
  const upper = []; const lower = [];
  for (let i = 0; i < closes.length; i++) {
    if (i < period - 1) { upper.push(null); lower.push(null); continue; }
    const slice = closes.slice(i - period + 1, i + 1);
    const mean = middle[i];
    const variance = slice.reduce((sum, value) => sum + (value - mean) ** 2, 0) / period;
    const deviation = Math.sqrt(variance);
    upper.push(mean + multiplier * deviation); lower.push(mean - multiplier * deviation);
  }
  return {
    upper: bars.map((bar, i) => ({ time: bar.time, value: upper[i] })).filter((x) => Number.isFinite(x.value)),
    middle: bars.map((bar, i) => ({ time: bar.time, value: middle[i] })).filter((x) => Number.isFinite(x.value)),
    lower: bars.map((bar, i) => ({ time: bar.time, value: lower[i] })).filter((x) => Number.isFinite(x.value))
  };
}
function calcVWAP(bars) {
  let tradeDate = ''; let pv = 0; let volume = 0;
  return bars.map((bar) => {
    const nextTradeDate = getTradeDate(bar);
    if (nextTradeDate !== tradeDate) { tradeDate = nextTradeDate; pv = 0; volume = 0; }
    const typical = (bar.high + bar.low + bar.close) / 3;
    const v = Math.max(0, Number(bar.volume) || 0);
    pv += typical * v; volume += v;
    return { time: bar.time, value: volume ? pv / volume : typical };
  });
}
function calcRSI(bars, period = 14) {
  const result = [];
  let avgGain = 0; let avgLoss = 0;
  for (let i = 0; i < bars.length; i++) {
    if (i === 0) continue;
    const change = bars[i].close - bars[i - 1].close;
    const gain = Math.max(change, 0); const loss = Math.max(-change, 0);
    if (i <= period) { avgGain += gain / period; avgLoss += loss / period; }
    else { avgGain = (avgGain * (period - 1) + gain) / period; avgLoss = (avgLoss * (period - 1) + loss) / period; }
    if (i >= period) {
      const value = avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss));
      result.push({ time: bars[i].time, value });
    }
  }
  return result;
}
function calcATR(bars, period = 14) {
  const tr = [];
  for (let i = 0; i < bars.length; i++) {
    const prevClose = i ? bars[i - 1].close : bars[i].close;
    tr.push(Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - prevClose), Math.abs(bars[i].low - prevClose)));
  }
  const output = []; let atr = 0;
  for (let i = 0; i < tr.length; i++) {
    if (i < period) atr += tr[i] / period;
    else atr = ((atr * (period - 1)) + tr[i]) / period;
    if (i >= period - 1) output.push({ time: bars[i].time, value: atr });
  }
  return output;
}
function calcMACD(bars) {
  const fast = calcEMA(bars, 12); const slow = calcEMA(bars, 26);
  const slowMap = new Map(slow.map((item) => [item.time, item.value]));
  const macd = fast.filter((item) => slowMap.has(item.time)).map((item) => ({ time: item.time, value: item.value - slowMap.get(item.time) }));
  const signal = calcEMA(macd.map((item) => ({ time: item.time, close: item.value })), 9);
  const signalMap = new Map(signal.map((item) => [item.time, item.value]));
  const histogram = macd.filter((item) => signalMap.has(item.time)).map((item) => ({ time: item.time, value: item.value - signalMap.get(item.time), color: item.value >= signalMap.get(item.time) ? 'rgba(58,190,145,.7)' : 'rgba(226,105,117,.7)' }));
  return { macd, signal, histogram };
}
function removeIndicatorPane(key) {
  const item = paneObjects[key];
  if (!item || !chart) return;
  try {
    // Lightweight Charts v5.2 exposes removePane()/paneIndex(), but the
    // setVisible() method is not present in every v5 build. Remove inactive
    // panes and recreate them when enabled instead of calling setVisible().
    const panes = typeof chart.panes === 'function' ? chart.panes() : [];
    const index = typeof item.pane.paneIndex === 'function'
      ? item.pane.paneIndex()
      : panes.indexOf(item.pane);
    if (Number.isInteger(index) && index > 0 && typeof chart.removePane === 'function') {
      chart.removePane(index);
    }
  } catch (error) {
    console.warn(`Nem sikerült eltávolítani a(z) ${key} indikátorpanelet:`, error);
  }
  delete paneObjects[key];
}

function createIndicatorPane(key) {
  const pane = chart.addPane(true);
  if (typeof pane.setPreserveEmptyPane === 'function') pane.setPreserveEmptyPane(true);

  if (key === 'rsi') {
    if (typeof pane.setHeight === 'function') pane.setHeight(100);
    const series = pane.addSeries(LightweightCharts.LineSeries, {
      color: '#b48cff', lineWidth: 1.5, priceLineVisible: false,
      lastValueVisible: true, title: 'RSI 14'
    });
    const overbought = series.createPriceLine({
      price: 70, color: '#8a6670', lineWidth: 1,
      lineStyle: LightweightCharts.LineStyle.Dashed,
      axisLabelVisible: false, title: '70'
    });
    const oversold = series.createPriceLine({
      price: 30, color: '#637e9a', lineWidth: 1,
      lineStyle: LightweightCharts.LineStyle.Dashed,
      axisLabelVisible: false, title: '30'
    });
    paneObjects.rsi = { pane, series, extra: [overbought, oversold] };
    return;
  }

  if (key === 'macd') {
    if (typeof pane.setHeight === 'function') pane.setHeight(115);
    const macd = pane.addSeries(LightweightCharts.LineSeries, {
      color: '#70b7ef', lineWidth: 1.4, priceLineVisible: false,
      lastValueVisible: false, title: 'MACD'
    });
    const signal = pane.addSeries(LightweightCharts.LineSeries, {
      color: '#e8b966', lineWidth: 1.2, priceLineVisible: false,
      lastValueVisible: false, title: 'Signal'
    });
    const histogram = pane.addSeries(LightweightCharts.HistogramSeries, {
      priceLineVisible: false, lastValueVisible: false, title: 'Histogram'
    });
    paneObjects.macd = { pane, series: [macd, signal, histogram] };
    return;
  }

  if (key === 'atr') {
    if (typeof pane.setHeight === 'function') pane.setHeight(95);
    const series = pane.addSeries(LightweightCharts.LineSeries, {
      color: '#e3a16e', lineWidth: 1.4, priceLineVisible: false,
      lastValueVisible: true, title: 'ATR 14'
    });
    paneObjects.atr = { pane, series };
  }
}

function ensureIndicatorPanes() {
  for (const key of ['rsi', 'macd', 'atr']) {
    if (state.indicators[key]) {
      if (!paneObjects[key]) createIndicatorPane(key);
    } else if (paneObjects[key]) {
      removeIndicatorPane(key);
    }
  }
}
function clearOverlayIndicators() {
  for (const key of Object.keys(overlaySeries)) {
    if (overlaySeries[key]) { chart.removeSeries(overlaySeries[key]); overlaySeries[key] = null; }
  }
}
function createOverlay(key, options) {
  if (!overlaySeries[key]) overlaySeries[key] = chart.addSeries(LightweightCharts.LineSeries, options);
  return overlaySeries[key];
}
function currentVisibleBars() {
  if (!state.replay.active) return state.candles;
  return state.candles.slice(0, Math.max(1, state.replay.index + 1));
}
function updateIndicators() {
  if (!chart || !state.candles.length) return;
  const bars = currentVisibleBars();
  clearOverlayIndicators();
  if (state.indicators.ema20) createOverlay('ema20', { color: '#e7bf6b', lineWidth: 1.4, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, title: 'EMA 20' }).setData(calcEMA(bars, 20));
  if (state.indicators.ema50) createOverlay('ema50', { color: '#91b7f4', lineWidth: 1.4, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, title: 'EMA 50' }).setData(calcEMA(bars, 50));
  if (state.indicators.vwap) createOverlay('vwap', { color: '#e38bd2', lineWidth: 1.7, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, title: 'VWAP' }).setData(calcVWAP(bars));
  if (state.indicators.bb) {
    const bb = calcBollinger(bars);
    createOverlay('bbUpper', { color: 'rgba(123,165,220,.75)', lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dashed, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, title: 'BB Upper' }).setData(bb.upper);
    createOverlay('bbMiddle', { color: 'rgba(123,165,220,.45)', lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, title: 'BB Basis' }).setData(bb.middle);
    createOverlay('bbLower', { color: 'rgba(123,165,220,.75)', lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dashed, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, title: 'BB Lower' }).setData(bb.lower);
  }
  ensureIndicatorPanes();
  if (state.indicators.rsi && paneObjects.rsi) {
    paneObjects.rsi.series.setData(calcRSI(bars));
  }
  if (state.indicators.macd && paneObjects.macd) {
    const result = calcMACD(bars);
    paneObjects.macd.series[0].setData(result.macd);
    paneObjects.macd.series[1].setData(result.signal);
    paneObjects.macd.series[2].setData(result.histogram);
  }
  if (state.indicators.atr && paneObjects.atr) {
    paneObjects.atr.series.setData(calcATR(bars));
  }
  const active = Object.entries(state.indicators).filter(([, value]) => value).map(([key]) => INDICATOR_NAMES[key]);
  $('indicatorStatus').textContent = active.length ? `Bekapcsolva: ${active.join(' · ')}` : 'Nincs külön indikátor bekapcsolva.';
  Object.keys(state.indicators).forEach((key) => {
    const button = $(`${key}Button`); if (button) button.setAttribute('aria-pressed', String(state.indicators[key]));
  });
  scheduleDrawingRender();
}

/* ---------- Chart and Soma levels ---------- */
function createChart() {
  if (!window.LightweightCharts) {
    showError('A grafikonkönyvtár nem töltődött be. Ellenőrizd az internetkapcsolatot vagy az unpkg.com elérését, majd töltsd újra az oldalt.');
    return false;
  }
  chart = LightweightCharts.createChart(els.chartHost, {
    autoSize: true,
    layout: { background: { type: 'solid', color: '#0b121a' }, textColor: '#9aabba', fontFamily: 'Inter, Segoe UI, sans-serif', fontSize: 11 },
    grid: { vertLines: { color: 'rgba(126,149,173,0.07)' }, horzLines: { color: 'rgba(126,149,173,0.09)' } },
    crosshair: { mode: LightweightCharts.CrosshairMode.Normal, vertLine: { color: '#7fa1c3', width: 1, style: LightweightCharts.LineStyle.Dashed, labelBackgroundColor: '#27415a' }, horzLine: { color: '#7fa1c3', width: 1, style: LightweightCharts.LineStyle.Dashed, labelBackgroundColor: '#27415a' } },
    rightPriceScale: { borderColor: '#263747', scaleMargins: { top: 0.08, bottom: 0.22 } },
    timeScale: { borderColor: '#263747', timeVisible: true, secondsVisible: false, rightOffset: 8, barSpacing: 8, minBarSpacing: 2, fixLeftEdge: false },
    localization: { timeFormatter: (time) => {
      const date = new Date(Number(time) * 1000);
      return new Intl.DateTimeFormat('hu-HU', { timeZone: 'America/New_York', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(date);
    } },
    handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
    handleScale: { mouseWheel: true, pinch: true, axisPressedMouseMove: true, axisDoubleClickReset: true }
  });
  createMainSeries();
  volumeSeries = chart.addSeries(LightweightCharts.HistogramSeries, { priceFormat: { type: 'volume' }, priceScaleId: 'volume', lastValueVisible: false, priceLineVisible: false });
  chart.priceScale('volume').applyOptions({ scaleMargins: { top: 0.83, bottom: 0 }, borderVisible: false, ticksVisible: false });
  chart.subscribeCrosshairMove(onCrosshairMove);
  chart.timeScale().subscribeVisibleLogicalRangeChange(scheduleDrawingRender);
  drawingCanvas = els.drawingCanvas; drawingContext = drawingCanvas.getContext('2d');
  attachDrawingEvents();
  resizeObserver = new ResizeObserver(() => { chart.applyOptions({ width: els.chartHost.clientWidth, height: els.chartHost.clientHeight }); resizeDrawingCanvas(); scheduleDrawingRender(); });
  resizeObserver.observe(els.chartHost);
  return true;
}
function createMainSeries() {
  const common = { priceLineVisible: true, lastValueVisible: true };
  if (state.chartType === 'bars') mainSeries = chart.addSeries(LightweightCharts.BarSeries, { ...common, upColor: '#2bbd91', downColor: '#e46f78' });
  else if (state.chartType === 'line') mainSeries = chart.addSeries(LightweightCharts.LineSeries, { ...common, color: '#67b7e9', lineWidth: 2, crosshairMarkerVisible: true });
  else if (state.chartType === 'area') mainSeries = chart.addSeries(LightweightCharts.AreaSeries, { ...common, lineColor: '#67b7e9', topColor: 'rgba(103,183,233,.28)', bottomColor: 'rgba(103,183,233,.015)', lineWidth: 2 });
  else mainSeries = chart.addSeries(LightweightCharts.CandlestickSeries, {
    ...common, upColor: '#2bbd91', downColor: '#e46f78', borderUpColor: '#2bbd91', borderDownColor: '#e46f78', wickUpColor: '#2bbd91', wickDownColor: '#e46f78'
  });
}
function applyChartType(type) {
  if (!['candles', 'bars', 'line', 'area'].includes(type) || type === state.chartType || !chart) return;
  state.chartType = type;
  if (mainSeries) chart.removeSeries(mainSeries);
  createMainSeries();
  $('chartType').value = type;
  updateRenderedData(true);
  safeStorageSet('md-chart-type', type);
}
function displayBars(bars) {
  if (state.chartType === 'line' || state.chartType === 'area') return bars.map((bar) => ({ time: bar.time, value: bar.close }));
  return bars.map((bar) => ({ time: bar.time, open: bar.open, high: bar.high, low: bar.low, close: bar.close }));
}
function removeLevelLines() {
  if (mainSeries) state.priceLines.forEach((line) => { try { mainSeries.removePriceLine(line); } catch { /* ignore removed series */ } });
  state.priceLines = [];
}
function isLevelEnabled(key) {
  const input = document.querySelector(`[data-level="${key}"]`);
  return Boolean(input && input.checked);
}
function renderLevels() {
  if (!mainSeries || !state.analysisBars.length) return;
  removeLevelLines();
  const allLevels = calculateLevels(state.analysisBars);
  currentLevels = allLevels;
  const selected = [];
  for (const key of LEVEL_NAMES) if (isLevelEnabled(key)) for (const level of (allLevels[key] || [])) selected.push({ ...level, group: key });
  state.priceLines = selected.map((level) => mainSeries.createPriceLine({
    price: level.price, color: level.color, lineWidth: 1,
    lineStyle: level.style === 'dotted' ? LightweightCharts.LineStyle.Dotted : level.style === 'dashed' ? LightweightCharts.LineStyle.Dashed : LightweightCharts.LineStyle.Solid,
    axisLabelVisible: true, title: level.label
  }));
  state.manualLines.filter((line) => line.market === state.market).forEach((line) => state.priceLines.push(mainSeries.createPriceLine({
    price: line.price, color: '#f0f3f6', lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dashed, axisLabelVisible: true, title: line.label || 'Saját szint'
  })));
  els.levelCount.textContent = String(selected.length);
  if (!selected.length) {
    const enabledCount = LEVEL_NAMES.filter(isLevelEnabled).length;
    els.levelList.innerHTML = enabledCount
      ? '<div class="empty-levels">A bekapcsolt szintekhez még nem található teljes session vagy korábbi napi/heti adat.</div>'
      : '<div class="empty-levels">Kapcsolj be egy vagy több szintet a „Soma szereti” panelen.</div>';
  } else {
    els.levelList.replaceChildren(...selected.map((level) => {
      const chip = document.createElement('div'); chip.className = 'level-chip';
      const dot = document.createElement('i'); dot.style.background = level.color;
      const label = document.createElement('b'); label.textContent = level.label;
      const price = document.createElement('span'); price.textContent = formatPrice(level.price);
      chip.append(dot, label, price); return chip;
    }));
  }
  const enabledCount = LEVEL_NAMES.filter(isLevelEnabled).length;
  const foundCount = LEVEL_NAMES.filter((key) => isLevelEnabled(key) && allLevels[key]?.length).length;
  els.chartStatus.textContent = enabledCount === 0 ? `${state.interval} · ${state.candles.length} gyertya · Soma-szintek kikapcsolva` : `${foundCount}/${enabledCount} kiválasztott szinttípus felismerve · New York-i session idők`;
}
function onCrosshairMove(param) {
  const data = param?.seriesData?.get(mainSeries);
  if (!data) { $('ohlcReadout').textContent = 'O H L C: —'; return; }
  if ('open' in data) $('ohlcReadout').textContent = `O ${formatPrice(data.open)} · H ${formatPrice(data.high)} · L ${formatPrice(data.low)} · C ${formatPrice(data.close)}`;
  else $('ohlcReadout').textContent = `Ár: ${formatPrice(data.value)}`;
}

/* ---------- Draw tools ---------- */
function setDrawTool(tool) {
  state.drawTool = tool;
  state.activeDrawing = null; state.channelDraft = null; drawingPointer = null;
  drawingCanvas.classList.toggle('drawing', tool !== 'cursor');
  document.querySelectorAll('[data-draw]').forEach((button) => button.classList.toggle('active', button.dataset.draw === tool));
  if (tool !== 'cursor') els.chartStatus.textContent = tool === 'channel' ? 'Párhuzamos csatorna: húzd meg az alapvonalat, majd kattints az eltolásra.' : 'Rajzeszköz aktív · kattints és húzd a charton.';
  scheduleDrawingRender();
}
function canvasPoint(event) {
  const rect = drawingCanvas.getBoundingClientRect();
  const x = event.clientX - rect.left; const y = event.clientY - rect.top;
  let time = chart.timeScale().coordinateToTime(x);
  if (time == null) {
    const logical = chart.timeScale().coordinateToLogical(x);
    const idx = Math.round(logical);
    if (Number.isFinite(idx) && state.candles[idx]) time = state.candles[idx].time;
  }
  const price = mainSeries.coordinateToPrice(y);
  if (time == null || !Number.isFinite(price)) return null;
  return { time: Number(time), price: Number(price) };
}
function attachDrawingEvents() {
  drawingCanvas.addEventListener('pointerdown', (event) => {
    if (state.drawTool === 'cursor') return;
    const point = canvasPoint(event); if (!point) return;
    event.preventDefault(); drawingCanvas.setPointerCapture(event.pointerId);
    if (state.drawTool === 'channel' && state.channelDraft) {
      const drawing = { id: crypto.randomUUID(), market: state.market, tool: 'channel', p1: state.channelDraft.p1, p2: state.channelDraft.p2, p3: point, color: '#8bbcf0' };
      state.drawings.push(drawing); state.channelDraft = null; saveDrawings(); setDrawTool('cursor'); return;
    }
    drawingPointer = { pointerId: event.pointerId, start: point, current: point };
    state.activeDrawing = { tool: state.drawTool, p1: point, p2: point, color: '#8bbcf0' };
    scheduleDrawingRender();
  });
  drawingCanvas.addEventListener('pointermove', (event) => {
    if (!drawingPointer || drawingPointer.pointerId !== event.pointerId) return;
    const point = canvasPoint(event); if (!point) return;
    drawingPointer.current = point;
    if (state.activeDrawing) state.activeDrawing.p2 = point;
    scheduleDrawingRender();
  });
  const finish = (event) => {
    if (!drawingPointer || drawingPointer.pointerId !== event.pointerId) return;
    const draft = state.activeDrawing;
    const end = canvasPoint(event) || drawingPointer.current || drawingPointer.start;
    drawingPointer = null; state.activeDrawing = null;
    if (draft) {
      if (draft.tool === 'hline') draft.p2 = draft.p1;
      else draft.p2 = end;
      if (draft.tool === 'channel') state.channelDraft = { p1: draft.p1, p2: draft.p2 };
      else {
        state.drawings.push({ id: crypto.randomUUID(), market: state.market, tool: draft.tool, p1: draft.p1, p2: draft.p2, color: draft.color });
        saveDrawings(); setDrawTool('cursor');
      }
    }
    scheduleDrawingRender();
  };
  drawingCanvas.addEventListener('pointerup', finish);
  drawingCanvas.addEventListener('pointercancel', finish);
}
function resizeDrawingCanvas() {
  if (!drawingCanvas || !drawingContext) return;
  const rect = drawingCanvas.getBoundingClientRect();
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  drawingCanvas.width = Math.round(rect.width * dpr);
  drawingCanvas.height = Math.round(rect.height * dpr);
  drawingContext.setTransform(dpr, 0, 0, dpr, 0, 0);
  scheduleDrawingRender();
}
function scheduleDrawingRender() {
  if (redrawRequested) return;
  redrawRequested = true;
  requestAnimationFrame(() => { redrawRequested = false; renderDrawings(); });
}
function pointToCanvas(point) {
  if (!chart || !mainSeries || !point) return null;
  const x = chart.timeScale().timeToCoordinate(point.time);
  const y = mainSeries.priceToCoordinate(point.price);
  return x == null || y == null ? null : { x, y };
}
function drawLine(ctx, a, b, color, width = 1.5, dash = []) {
  if (!a || !b) return;
  ctx.beginPath(); ctx.strokeStyle = color; ctx.lineWidth = width; ctx.setLineDash(dash); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke(); ctx.setLineDash([]);
}
function renderOneDrawing(ctx, drawing, width, height, preview = false) {
  const a = pointToCanvas(drawing.p1); const b = pointToCanvas(drawing.p2);
  if (!a) return;
  const color = drawing.color || '#8bbcf0'; ctx.globalAlpha = preview ? 0.75 : 0.95;
  if (drawing.tool === 'hline') drawLine(ctx, { x: 0, y: a.y }, { x: width - 58, y: a.y }, color, 1.5, [6, 4]);
  else if (drawing.tool === 'vline') drawLine(ctx, { x: a.x, y: 0 }, { x: a.x, y: height - 23 }, color, 1.2, [5, 4]);
  else if (drawing.tool === 'trend') drawLine(ctx, a, b || a, color, 1.6);
  else if (drawing.tool === 'ray') {
    if (!b) return;
    const dx = b.x - a.x; const dy = b.y - a.y;
    if (Math.abs(dx) < 0.5) drawLine(ctx, a, { x: a.x, y: dy >= 0 ? height : 0 }, color, 1.6);
    else { const factor = (width - 58 - a.x) / dx; drawLine(ctx, a, { x: width - 58, y: a.y + dy * factor }, color, 1.6); }
  } else if (drawing.tool === 'rect') {
    if (!b) return;
    const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y), w = Math.abs(b.x - a.x), h = Math.abs(b.y - a.y);
    ctx.fillStyle = `${color}18`; ctx.strokeStyle = color; ctx.lineWidth = 1.3; ctx.setLineDash([5, 3]); ctx.fillRect(x, y, w, h); ctx.strokeRect(x, y, w, h); ctx.setLineDash([]);
  } else if (drawing.tool === 'fib') {
    if (!b) return;
    const levels = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
    const x1 = Math.min(a.x, b.x), x2 = width - 58;
    levels.forEach((ratio) => {
      const price = drawing.p1.price + (drawing.p2.price - drawing.p1.price) * ratio;
      const y = mainSeries.priceToCoordinate(price); if (y == null) return;
      const shade = ratio === 0.5 ? '#e5c27b' : color;
      drawLine(ctx, { x: x1, y }, { x: x2, y }, shade, ratio === 0.5 ? 1.3 : 0.9, ratio === 0.5 ? [] : [4, 4]);
      ctx.fillStyle = shade; ctx.font = '9px Segoe UI'; ctx.fillText(`${(ratio * 100).toFixed(1)}%`, x2 - 42, y - 3);
    });
  } else if (drawing.tool === 'channel') {
    const c = pointToCanvas(drawing.p3); if (!b || !c) return;
    const dx = b.x - a.x, dy = b.y - a.y, px = c.x - a.x, py = c.y - a.y;
    const length = Math.hypot(dx, dy) || 1; const offset = (dx * py - dy * px) / length;
    const nx = -dy / length * offset, ny = dx / length * offset;
    const c1 = { x: a.x + nx, y: a.y + ny }, c2 = { x: b.x + nx, y: b.y + ny };
    drawLine(ctx, a, b, color, 1.5); drawLine(ctx, c1, c2, color, 1.5); drawLine(ctx, a, c1, `${color}99`, 1, [4, 3]); drawLine(ctx, b, c2, `${color}99`, 1, [4, 3]);
  }
  ctx.globalAlpha = 1;
}
function renderDrawings() {
  if (!drawingContext || !chart || !mainSeries) return;
  const width = drawingCanvas.clientWidth, height = drawingCanvas.clientHeight;
  drawingContext.clearRect(0, 0, width, height);
  state.drawings.filter((drawing) => drawing.market === state.market).forEach((drawing) => renderOneDrawing(drawingContext, drawing, width, height));
  if (state.activeDrawing) renderOneDrawing(drawingContext, state.activeDrawing, width, height, true);
  if (state.channelDraft) {
    const preview = { ...state.channelDraft, p3: state.channelDraft.p2, tool: 'channel', color: '#d8b46b' };
    renderOneDrawing(drawingContext, preview, width, height, true);
  }
}
function saveDrawings() { safeStorageSet('md-drawings', state.drawings); renderDrawingList(); }
function renderDrawingList() {
  const current = state.drawings.filter((drawing) => drawing.market === state.market);
  $('drawingCount').textContent = String(current.length);
  if (!current.length) { $('drawingList').innerHTML = '<div class="empty-levels">Még nincs rajz a chartra.</div>'; return; }
  $('drawingList').replaceChildren(...current.map((drawing) => {
    const row = document.createElement('div'); row.className = 'drawing-row';
    const text = document.createElement('span');
    const title = ({ hline: 'Vízszintes szint', vline: 'Függőleges vonal', trend: 'Trendvonal', ray: 'Sugár', rect: 'Téglalap', fib: 'Fibonacci', channel: 'Párhuzamos csatorna' })[drawing.tool] || drawing.tool;
    text.innerHTML = `<b>${title}</b><small>${formatPrice(drawing.p1.price)}${drawing.p2 ? ` → ${formatPrice(drawing.p2.price)}` : ''} · ${formatLocalTime(drawing.p1.time)}</small>`;
    const actions = document.createElement('div'); actions.className = 'row-actions';
    const remove = document.createElement('button'); remove.className = 'row-delete'; remove.type = 'button'; remove.textContent = 'Törlés';
    remove.addEventListener('click', () => { state.drawings = state.drawings.filter((item) => item.id !== drawing.id); saveDrawings(); scheduleDrawingRender(); });
    actions.append(remove); row.append(text, actions); return row;
  }));
}

/* ---------- Replay ---------- */
function updateRenderedData(resetView = false) {
  if (!state.candles.length || !mainSeries) return;
  const visible = currentVisibleBars();
  mainSeries.setData(displayBars(visible));
  volumeSeries.setData(visible.map((bar) => ({ time: bar.time, value: bar.volume || 0, color: bar.close >= bar.open ? 'rgba(43,189,145,0.25)' : 'rgba(228,111,120,0.25)' })));
  const visibleTime = visible.at(-1)?.time;
  state.analysisBars = (state.rawAnalysisBars || state.candles).filter((bar) => !state.replay.active || bar.time <= visibleTime);
  updateIndicators(); renderLevels(); updateReplayUI(); scheduleDrawingRender();
  if (resetView) chart.timeScale().fitContent();
  else if (state.replay.active) {
    const from = Math.max(0, visible.length - 180);
    chart.timeScale().setVisibleLogicalRange({ from, to: Math.max(from + 20, visible.length - 1) });
  }
}
function updateReplayUI() {
  const r = state.replay;
  $('replayState').textContent = r.active ? (r.playing ? 'Lejátszás' : 'Replay mód') : 'Élő nézet';
  $('replayState').classList.toggle('active', r.active);
  $('replayToggle').textContent = r.active ? 'Kilépés a replayből' : 'Replay mód';
  $('replayStart').disabled = !r.active || r.playing;
  $('replayPause').disabled = !r.active || !r.playing;
  $('replayReset').disabled = !r.active;
  els.replaySlider.disabled = !r.active;
  els.replaySlider.max = String(Math.max(1, state.candles.length));
  if (r.active) {
    els.replaySlider.value = String(r.index + 1);
    const bar = state.candles[r.index];
    $('replayTime').textContent = bar ? formatLocalTime(bar.time) : '—';
    $('replayPosition').textContent = `${r.index + 1} / ${state.candles.length} gyertya`;
  } else {
    $('replayTime').textContent = state.candles.length ? formatLocalTime(state.candles.at(-1).time) : '—';
    $('replayPosition').textContent = 'Replay kikapcsolva';
  }
}
function stopReplayTimer() {
  if (state.replay.timer) clearInterval(state.replay.timer);
  state.replay.timer = null; state.replay.playing = false;
}
function setReplayIndex(index) {
  state.replay.index = Math.min(Math.max(0, Number(index) || 0), state.candles.length - 1);
  updateRenderedData(false);
}
function enterReplay() {
  if (state.candles.length < 2) { alert('Nincs elegendő gyertya a visszajátszáshoz.'); return; }
  if (state.isDemo) {
    alert('Figyelem: jelenleg bemutatóadatok láthatók. A visszajátszás csak a kezelőfelület kipróbálására szolgál, nem piaci visszatesztelés.');
  }
  state.replay.active = true; state.replay.index = Math.max(1, state.candles.length - 1);
  updateReplayUI(); updateRenderedData(true);
}
function exitReplay() {
  stopReplayTimer(); state.replay.active = false; state.replay.index = Math.max(0, state.candles.length - 1);
  updateReplayUI(); updateRenderedData(true);
}
function startReplay() {
  if (!state.replay.active || state.replay.playing) return;
  if (state.replay.index >= state.candles.length - 1) setReplayIndex(Math.max(0, Math.floor(state.candles.length * 0.35)));
  state.replay.playing = true;
  const step = () => {
    if (state.replay.index >= state.candles.length - 1) { stopReplayTimer(); updateReplayUI(); return; }
    setReplayIndex(state.replay.index + 1);
  };
  state.replay.timer = window.setInterval(step, 1000 / state.replay.speed);
  updateReplayUI();
}

/* ---------- Alerts ---------- */
function updateAlertForm() {
  const type = $('alertType').value;
  $('alertValueWrap').hidden = type === 'ema_bull' || type === 'ema_bear' || type === 'level_touch';
  $('alertLevelWrap').hidden = type !== 'level_touch';
  $('alertValue').step = type.startsWith('rsi_') ? '1' : '0.25';
  $('alertValue').placeholder = type.startsWith('rsi_') ? 'pl. 70' : 'pl. 21000';
}
function createAlert(event) {
  event.preventDefault();
  const type = $('alertType').value;
  const value = Number($('alertValue').value);
  const rule = { id: crypto.randomUUID(), market: state.market, type, enabled: true, createdAt: Date.now(), firedAt: 0 };
  if (!['ema_bull', 'ema_bear', 'level_touch'].includes(type)) {
    if (!Number.isFinite(value)) { alert('Adj meg egy érvényes értéket.'); return; }
    if (type.startsWith('rsi_') && (value < 0 || value > 100)) { alert('Az RSI értéke 0 és 100 közötti lehet.'); return; }
    rule.value = value;
  }
  if (type === 'level_touch') rule.level = $('alertLevel').value;
  state.alertRules.unshift(rule); saveAlertRules(); renderAlerts(); $('alertValue').value = '';
}
function saveAlertRules() { safeStorageSet('md-alert-rules', state.alertRules); }
function renderAlerts() {
  const current = state.alertRules.filter((rule) => rule.market === state.market);
  if (!current.length) { $('alertList').innerHTML = '<div class="empty-levels">Még nincs beállított riasztás.</div>'; return; }
  $('alertList').replaceChildren(...current.map((rule) => {
    const row = document.createElement('div'); row.className = 'alert-row';
    const info = document.createElement('span');
    let detail = '';
    if (rule.type === 'level_touch') detail = rule.level.toUpperCase();
    else if (rule.value !== undefined) detail = String(rule.value);
    info.innerHTML = `<b>${ALERT_LABELS[rule.type] || rule.type}</b><small>${rule.market} · ${detail || 'indikátor feltétel'} · ${rule.firedAt ? `jelzett: ${new Date(rule.firedAt).toLocaleString('hu-HU')}` : 'várakozik'}</small>`;
    const actions = document.createElement('div'); actions.className = 'row-actions';
    const remove = document.createElement('button'); remove.className = 'row-delete'; remove.type = 'button'; remove.textContent = 'Törlés';
    remove.addEventListener('click', () => { state.alertRules = state.alertRules.filter((item) => item.id !== rule.id); saveAlertRules(); renderAlerts(); });
    actions.append(remove); row.append(info, actions); return row;
  }));
}
function evaluateAlerts() {
  if (state.isDemo || state.staleData || state.replay.active || state.candles.length < 3) return;
  const bars = state.candles; const current = bars.at(-1); const previous = bars.at(-2);
  const key = `${state.market}:${current.time}`;
  if (lastAlertEvaluationKey === key) return;
  lastAlertEvaluationKey = key;
  const ema20 = calcEMA(bars, 20); const ema50 = calcEMA(bars, 50);
  const rsi = calcRSI(bars, 14);
  const ema20prev = ema20.at(-2)?.value, ema20now = ema20.at(-1)?.value;
  const ema50prev = ema50.at(-2)?.value, ema50now = ema50.at(-1)?.value;
  const rsiPrev = rsi.at(-2)?.value, rsiNow = rsi.at(-1)?.value;
  const analysisBar = state.analysisBars.at(-1) || current;
  const latestLevels = calculateLevels(state.analysisBars);
  for (const rule of state.alertRules) {
    if (rule.market !== state.market || !rule.enabled || rule.firedAt) continue;
    let hit = false;
    if (rule.type === 'price_above') hit = previous.close <= rule.value && current.close > rule.value;
    else if (rule.type === 'price_below') hit = previous.close >= rule.value && current.close < rule.value;
    else if (rule.type === 'rsi_above') hit = Number.isFinite(rsiPrev) && Number.isFinite(rsiNow) && rsiPrev <= rule.value && rsiNow > rule.value;
    else if (rule.type === 'rsi_below') hit = Number.isFinite(rsiPrev) && Number.isFinite(rsiNow) && rsiPrev >= rule.value && rsiNow < rule.value;
    else if (rule.type === 'ema_bull') hit = Number.isFinite(ema20prev) && Number.isFinite(ema50prev) && ema20prev <= ema50prev && ema20now > ema50now;
    else if (rule.type === 'ema_bear') hit = Number.isFinite(ema20prev) && Number.isFinite(ema50prev) && ema20prev >= ema50prev && ema20now < ema50now;
    else if (rule.type === 'level_touch') {
      const item = (latestLevels[rule.level] || [])[0];
      hit = Boolean(item && analysisBar.low <= item.price && analysisBar.high >= item.price);
    }
    if (hit) {
      rule.firedAt = Date.now();
      const detail = rule.value !== undefined ? ` (${formatPrice(rule.value)})` : rule.level ? ` (${rule.level.toUpperCase()})` : '';
      const message = `${state.market}: ${ALERT_LABELS[rule.type]}${detail}. Ár: ${formatPrice(current.close)}.`;
      notifyUser('Market Desk – jelzés', message);
      sendTelegramAlert(message);
    }
  }
  saveAlertRules(); renderAlerts();
}
function notifyUser(title, body) {
  if ('Notification' in window && Notification.permission === 'granted') new Notification(title, { body, tag: `md-${state.market}` });
}
async function requestBrowserNotifications() {
  if (!('Notification' in window)) { alert('Ebben a böngészőben nem érhető el a rendszerértesítés.'); return; }
  const permission = await Notification.requestPermission();
  alert(permission === 'granted' ? 'A böngészőértesítések engedélyezve.' : 'Az értesítési engedély nem lett megadva.');
}
function saveTelegramSettings() {
  state.telegram = { token: $('telegramToken').value.trim(), chatId: $('telegramChatId').value.trim() };
  safeStorageSet('md-telegram-config', state.telegram);
  alert('A Telegram-beállításokat ezen a gépen elmentettem.');
}
async function sendTelegramAlert(message) {
  if (!state.telegram.token || !state.telegram.chatId) return;
  try {
    await fetch('/api/telegram/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...state.telegram, message: `Market Desk · ${message}` }) });
  } catch (error) { console.warn('Telegram értesítés nem sikerült:', error); }
}
async function testTelegram() {
  const token = $('telegramToken').value.trim(); const chatId = $('telegramChatId').value.trim();
  if (!token || !chatId) { alert('Add meg a Bot token és Chat ID mezőket.'); return; }
  try {
    const response = await fetch('/api/telegram/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, chatId, message: 'A Market Desk Telegram-kapcsolata működik.' }) });
    const payload = await response.json();
    if (!response.ok || !payload.ok) throw new Error(payload.error || 'Telegram küldési hiba');
    alert('Tesztüzenet elküldve a Telegramra.');
  } catch (error) { alert(`Telegram hiba: ${error.message}`); }
}

/* ---------- Data loading and storage ---------- */
function showError(message) {
  els.chartLoading.hidden = true; els.chartError.hidden = false; els.chartError.textContent = message;
  els.chartStatus.textContent = 'Adatkapcsolati hiba'; setConnection('error', 'Nincs adat');
}
function showLoading() {
  els.chartError.hidden = true; els.chartLoading.hidden = false;
  els.chartLoading.querySelector('b').textContent = 'Árfolyamadatok betöltése';
  els.chartLoading.querySelector('small').textContent = 'Kapcsolódás az adatforráshoz… szerverhiba esetén helyi bemutató chart indul.';
  setConnection('loading', 'Frissítés');
}
function hideLoading() { els.chartLoading.hidden = true; els.chartError.hidden = true; }
async function getJSON(url) {
  let response;
  try { response = await fetch(url, { cache: 'no-store' }); }
  catch (error) { throw new Error(`Nem érem el a helyi adatkapcsolatot (${error.message}). Ellenőrizd, hogy a Market Desk indítóablaka fut-e, és az alkalmazást az indító által megnyitott 127.0.0.1 címen használod-e. Ne közvetlenül az index.html fájlt nyisd meg.`); }
  let payload;
  try { payload = await response.json(); } catch { throw new Error(`A helyi szerver nem JSON választ küldött (HTTP ${response.status}).`); }
  if (!response.ok) throw new Error(payload.error || payload.hint || `HTTP ${response.status}`);
  return payload;
}
/* ---------- Browser-side fallback data ---------- */
// This fallback deliberately lives in the browser. It means the chart can still
// open when the user double-clicks index.html or the local Python server is off.
// These synthetic bars are always labelled DEMO and must never be used to trade.
function makeSeededRandom(seed) {
  let value = seed >>> 0;
  return () => {
    value = (value + 0x6D2B79F5) | 0;
    let t = Math.imul(value ^ (value >>> 15), 1 | value);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function randomNormal(random) {
  const u = Math.max(1e-9, random());
  const v = Math.max(1e-9, random());
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
function isDemoMarketOpen(unixSeconds) {
  const p = getNYParts(unixSeconds);
  const weekday = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
  if (weekday === 6) return false; // Saturday
  if (weekday === 0) return p.minutes >= 18 * 60; // Sunday from 18:00 ET
  if (weekday === 5) return p.minutes < 17 * 60; // Friday close
  return !(p.minutes >= 17 * 60 && p.minutes < 18 * 60); // daily maintenance break
}
function generateBrowserDemoBars(symbol, secondsPerBar, lookbackSeconds, seed) {
  const random = makeSeededRandom(seed);
  const nq = symbol === 'NQ=F';
  let price = nq ? 21800 : 6100;
  const pointVolatility = nq ? 6.5 : 2.0;
  const now = Math.floor(Date.now() / 1000);
  const start = Math.floor((now - lookbackSeconds) / secondsPerBar) * secondsPerBar;
  const output = [];
  let index = 0;
  for (let stamp = start; stamp <= now; stamp += secondsPerBar) {
    if (!isDemoMarketOpen(stamp)) continue;
    const p = getNYParts(stamp);
    const sessionBoost = (p.minutes >= 8 * 60 + 30 && p.minutes <= 11 * 60) ? 1.65 : 1;
    const wave = Math.sin(index / 47) * pointVolatility * 0.18;
    const move = wave + randomNormal(random) * pointVolatility * sessionBoost;
    const open = price;
    const close = Math.max(1, open + move);
    const upperWick = Math.abs(randomNormal(random)) * pointVolatility * 0.48;
    const lowerWick = Math.abs(randomNormal(random)) * pointVolatility * 0.48;
    output.push({
      time: stamp,
      open: Number(open.toFixed(2)),
      high: Number((Math.max(open, close) + upperWick).toFixed(2)),
      low: Number((Math.min(open, close) - lowerWick).toFixed(2)),
      close: Number(close.toFixed(2)),
      volume: Math.max(1, Math.round(80 + random() * 2600))
    });
    price = close;
    index++;
  }
  return output;
}
function aggregateBrowserBars(rows, interval, weekly = false) {
  const groups = new Map();
  for (const bar of rows) {
    let key;
    if (weekly) key = mondayKey(getTradeDate(bar));
    else if (interval === '1d') key = getTradeDate(bar);
    else {
      const seconds = ({ '15m': 900, '30m': 1800, '1h': 3600, '4h': 14400 })[interval];
      key = String(Math.floor(bar.time / seconds) * seconds);
    }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(bar);
  }
  return [...groups.entries()].sort((a, b) => (interval === '1d' || weekly) ? String(a[0]).localeCompare(String(b[0])) : Number(a[0]) - Number(b[0])).map(([key, chunk]) => ({
    time: interval === '1d' || weekly ? chunk[0].time : Number(key),
    open: chunk[0].open,
    high: Math.max(...chunk.map((x) => x.high)),
    low: Math.min(...chunk.map((x) => x.low)),
    close: chunk.at(-1).close,
    volume: chunk.reduce((sum, x) => sum + (x.volume || 0), 0)
  }));
}
function makeBrowserDemoPayload(symbol, interval, reason = '') {
  const seed = symbol === 'NQ=F' ? 78231 : 41927;
  const analysisBars = generateBrowserDemoBars(symbol, 300, 30 * 86400, seed);
  let bars;
  if (interval === '1m') {
    bars = generateBrowserDemoBars(symbol, 60, 5 * 86400, seed + 13).slice(-1800);
  } else if (interval === '5m') bars = analysisBars;
  else if (interval === '1w') bars = aggregateBrowserBars(analysisBars, interval, true);
  else bars = aggregateBrowserBars(analysisBars, interval);
  return {
    symbol, interval, bars, analysisBars,
    provider: 'Böngészős DEMÓ-adat (szintetikus)',
    staleData: false, isDemo: true,
    demoReason: reason || 'A helyi adatkapcsolat nem érhető el; a chart helyi bemutatóadatokkal indult.',
    note: 'Szintetikus bemutatóadat. Nem valós piaci árfolyam, kereskedéshez nem használható.',
    serverTime: Math.floor(Date.now() / 1000)
  };
}
async function loadPayload() {
  const market = MARKETS[state.market];
  const query = `symbol=${encodeURIComponent(market.ticker)}&interval=${encodeURIComponent(state.interval)}`;

  // file:// pages cannot call relative /api paths. Skip futile fetch attempts.
  if (location.protocol === 'file:') {
    return makeBrowserDemoPayload(market.ticker, state.interval,
      'Az index.html közvetlenül lett megnyitva. A szintetikus adatok helyben, szerver nélkül készültek.');
  }

  let liveError;
  try { return await getJSON(`/api/bars?${query}`); }
  catch (error) { liveError = error; console.warn('Valós adatforrás nem érhető el:', error); }

  try {
    const demo = await getJSON(`/api/demo-bars?${query}`);
    demo.demoReason = liveError?.message || 'A valódi árfolyamforrás nem adott adatot.';
    return demo;
  } catch (serverDemoError) {
    console.warn('A helyi bemutató API sem érhető el; böngészős demó indul:', serverDemoError);
    return makeBrowserDemoPayload(market.ticker, state.interval,
      `Helyi szerver: ${liveError?.message || 'nem érhető el'}. Szerveres demó: ${serverDemoError.message}`);
  }
}
async function loadData({ fit = false } = {}) {
  const loadId = ++currentLoadId;
  stopReplayTimer(); state.replay.active = false;
  showLoading();
  try {
    const payload = await loadPayload();
    if (loadId !== currentLoadId) return;
    if (!Array.isArray(payload.bars) || payload.bars.length < 2) throw new Error('Az adatforrás nem adott vissza elegendő gyertyát.');
    state.candles = payload.bars.map((bar) => ({ ...bar, time: Number(bar.time) })).sort((a, b) => a.time - b.time);
    state.rawAnalysisBars = Array.isArray(payload.analysisBars) && payload.analysisBars.length ? payload.analysisBars : payload.bars;
    state.analysisBars = state.rawAnalysisBars;
    state.isDemo = Boolean(payload.isDemo); state.staleData = Boolean(payload.staleData); state.provider = payload.provider || 'Ismeretlen adatforrás';
    els.demoBanner.hidden = !state.isDemo && !state.staleData;
    if (state.isDemo) els.demoBanner.textContent = `⚠ BEMUTATÓ ADAT – nem valós piaci árfolyam. ${payload.demoReason ? `Yahoo hiba: ${payload.demoReason}` : ''} A riasztások és visszatesztelés nem használhatók kereskedési döntéshez.`;
    else if (state.staleData) els.demoBanner.textContent = '⚠ GYORSÍTÓTÁR-BÓL BETÖLTÖTT ADAT – az árfolyam nem frissült most. Ellenőrizd a szolgáltatót, mielőtt bármilyen elemzést használsz.';
    mainSeries.setData(displayBars(state.candles));
    volumeSeries.setData(state.candles.map((bar) => ({ time: bar.time, value: bar.volume || 0, color: bar.close >= bar.open ? 'rgba(43,189,145,0.25)' : 'rgba(228,111,120,0.25)' })));
    updateIndicators(); renderLevels(); renderDrawingList();
    if (fit || !lastLoadedAt) chart.timeScale().fitContent();
    const latest = state.candles.at(-1); const previous = state.candles.at(-2);
    els.lastPrice.textContent = formatPrice(latest.close);
    const change = latest.close - previous.close; const changePct = previous.close ? (change / previous.close) * 100 : 0;
    els.priceChange.textContent = `${change >= 0 ? '+' : ''}${formatPrice(change)} (${changePct >= 0 ? '+' : ''}${changePct.toFixed(2)}%) · utolsó két gyertya`;
    els.priceChange.style.color = change >= 0 ? '#48cda2' : '#ed858b';
    lastLoadedAt = new Date();
    els.dataTimestamp.textContent = `${payload.provider || 'Adatforrás'} · Frissítve: ${lastLoadedAt.toLocaleTimeString('hu-HU')} · ${state.candles.length.toLocaleString('hu-HU')} gyertya`;
    setConnection(state.isDemo ? 'warning' : state.staleData ? 'warning' : 'connected', state.isDemo ? 'Bemutató adat' : state.staleData ? 'Nem friss adat' : 'Adatok betöltve');
    els.chartStatus.textContent = `${MARKETS[state.market].ticker} · ${state.interval} · ${state.candles.length} gyertya`;
    hideLoading();
    state.replay.index = state.candles.length - 1; updateReplayUI(); updateChartTypeSelection();
    lastAlertEvaluationKey = '';
    if (!state.isDemo && !state.staleData) evaluateAlerts();
    updateMarketUI(); scheduleDrawingRender();
  } catch (error) {
    if (loadId !== currentLoadId) return;
    console.error(error); showError(error.message);
  }
}
function updateChartTypeSelection() { $('chartType').value = state.chartType; }
function selectMarket(key) {
  if (!MARKETS[key] || key === state.market) return;
  state.market = key; stopReplayTimer(); state.replay.active = false;
  updateMarketUI(); renderDrawingList(); loadData({ fit: true });
}
function selectInterval(interval) {
  if (!INTERVALS.includes(interval) || interval === state.interval) return;
  state.interval = interval; updateIntervalUI(); loadData({ fit: true });
}
function setSomaPanel(open) {
  els.somaButton.setAttribute('aria-expanded', String(open)); els.somaPanel.hidden = !open;
}
function loadPreferences() {
  const enabled = safeStorageGet('md-level-toggles', {});
  LEVEL_NAMES.forEach((key) => { const input = document.querySelector(`[data-level="${key}"]`); if (input) input.checked = Boolean(enabled[key]); });
  state.session = { ...state.session, ...safeStorageGet('md-session-times', {}) };
  for (const id of ['asiaStart', 'asiaEnd', 'londonStart', 'londonEnd']) { const input = $(id); if (input) input.value = state.session[id]; }
  state.manualLines = safeStorageGet('md-manual-lines', []);
  state.drawings = safeStorageGet('md-drawings', []);
  state.indicators = { ...state.indicators, ...safeStorageGet('md-indicators', {}) };
  state.chartType = safeStorageGet('md-chart-type', 'candles');
  state.alertRules = safeStorageGet('md-alert-rules', []);
  state.telegram = safeStorageGet('md-telegram-config', { token: '', chatId: '' });
  $('telegramToken').value = state.telegram.token || ''; $('telegramChatId').value = state.telegram.chatId || '';
}
function saveLevelPreferences() {
  const enabled = {}; LEVEL_NAMES.forEach((key) => { enabled[key] = isLevelEnabled(key); }); safeStorageSet('md-level-toggles', enabled);
}
function saveSessionTimes() {
  const next = {};
  for (const id of ['asiaStart', 'asiaEnd', 'londonStart', 'londonEnd']) {
    const value = $(id).value; if (parseClock(value) === null) { alert('Kérlek, érvényes időpontot adj meg.'); return; } next[id] = value;
  }
  state.session = next; safeStorageSet('md-session-times', next); renderLevels();
  els.chartStatus.textContent = 'Session idők elmentve · New York-i idő';
}
function saveWorkspace() {
  const levels = {}; LEVEL_NAMES.forEach((key) => { levels[key] = isLevelEnabled(key); });
  const workspace = { version: 5, market: state.market, interval: state.interval, chartType: state.chartType, indicators: state.indicators, levels, session: state.session, manualLines: state.manualLines, drawings: state.drawings, alertRules: state.alertRules };
  const blob = new Blob([JSON.stringify(workspace, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = `market-desk-workspace-${new Date().toISOString().slice(0, 10)}.json`; a.click(); URL.revokeObjectURL(url);
}
async function importWorkspace(file) {
  try {
    const content = await file.text(); const workspace = JSON.parse(content);
    if (![4, 5].includes(workspace.version)) throw new Error('Nem támogatott Market Desk munkaterület-fájl.');
    if (workspace.market in MARKETS) state.market = workspace.market;
    if (INTERVALS.includes(workspace.interval)) state.interval = workspace.interval;
    const importedChartType = ['candles', 'bars', 'line', 'area'].includes(workspace.chartType) ? workspace.chartType : 'candles';
    state.indicators = { ...state.indicators, ...(workspace.indicators || {}) };
    state.session = { ...state.session, ...(workspace.session || {}) };
    state.manualLines = Array.isArray(workspace.manualLines) ? workspace.manualLines : [];
    state.drawings = Array.isArray(workspace.drawings) ? workspace.drawings : [];
    state.alertRules = Array.isArray(workspace.alertRules) ? workspace.alertRules : [];
    LEVEL_NAMES.forEach((key) => { const input = document.querySelector(`[data-level="${key}"]`); if (input) input.checked = Boolean(workspace.levels?.[key]); });
    safeStorageSet('md-indicators', state.indicators); safeStorageSet('md-session-times', state.session); safeStorageSet('md-manual-lines', state.manualLines); safeStorageSet('md-drawings', state.drawings); safeStorageSet('md-alert-rules', state.alertRules); safeStorageSet('md-chart-type', state.chartType);
    saveLevelPreferences();
    for (const id of ['asiaStart', 'asiaEnd', 'londonStart', 'londonEnd']) $(id).value = state.session[id];
    updateMarketUI(); updateIntervalUI(); applyChartType(importedChartType); updateIndicators(); renderAlerts(); renderDrawingList(); loadData({ fit: true });
    alert('Munkaterület importálva.');
  } catch (error) { alert(`Nem sikerült importálni: ${error.message}`); }
}

/* ---------- Chart ranges ---------- */
function setVisibleRange(range) {
  if (!chart || !state.candles.length) return;
  const seconds = { '1d': 86400, '5d': 5 * 86400, '1m': 30 * 86400, '3m': 90 * 86400 }[range];
  if (!seconds) { chart.timeScale().fitContent(); }
  else {
    const end = currentVisibleBars().at(-1).time; const start = end - seconds;
    const bars = currentVisibleBars(); let from = bars.findIndex((bar) => bar.time >= start);
    if (from < 0) from = 0;
    chart.timeScale().setVisibleLogicalRange({ from, to: bars.length - 1 });
  }
  document.querySelectorAll('[data-range]').forEach((button) => button.classList.toggle('active', button.dataset.range === range));
}

/* ---------- Events / startup ---------- */
function initEvents() {
  document.querySelectorAll('[data-market]').forEach((button) => button.addEventListener('click', () => selectMarket(button.dataset.market)));
  document.querySelectorAll('[data-interval]').forEach((button) => button.addEventListener('click', () => selectInterval(button.dataset.interval)));
  els.somaButton.addEventListener('click', () => setSomaPanel(els.somaButton.getAttribute('aria-expanded') !== 'true'));
  document.querySelectorAll('[data-level]').forEach((input) => input.addEventListener('change', () => { saveLevelPreferences(); renderLevels(); }));
  els.refreshButton.addEventListener('click', () => loadData());
  els.fitButton.addEventListener('click', () => setVisibleRange('all'));
  els.resetZoomButton.addEventListener('click', () => setVisibleRange('all'));
  $('chartType').addEventListener('change', (event) => applyChartType(event.target.value));
  $('logScale').addEventListener('change', (event) => chart.applyOptions({ rightPriceScale: { mode: event.target.checked ? LightweightCharts.PriceScaleMode.Logarithmic : LightweightCharts.PriceScaleMode.Normal } }));
  document.querySelectorAll('[data-range]').forEach((button) => button.addEventListener('click', () => setVisibleRange(button.dataset.range)));
  $('saveSessionTimes').addEventListener('click', saveSessionTimes);
  document.querySelectorAll('[data-draw]').forEach((button) => button.addEventListener('click', () => setDrawTool(button.dataset.draw)));
  $('undoDrawing').addEventListener('click', () => { const index = state.drawings.map((item) => item.market).lastIndexOf(state.market); if (index >= 0) state.drawings.splice(index, 1); saveDrawings(); scheduleDrawingRender(); });
  $('clearDrawings').addEventListener('click', () => { if (!confirm(`Törlöd az összes ${state.market} rajzot?`)) return; state.drawings = state.drawings.filter((item) => item.market !== state.market); saveDrawings(); scheduleDrawingRender(); });
  for (const key of Object.keys(state.indicators)) {
    const button = $(`${key}Button`);
    if (button) button.addEventListener('click', () => { state.indicators[key] = !state.indicators[key]; safeStorageSet('md-indicators', state.indicators); updateIndicators(); });
  }
  $('replayToggle').addEventListener('click', () => state.replay.active ? exitReplay() : enterReplay());
  $('replayStart').addEventListener('click', startReplay);
  $('replayPause').addEventListener('click', () => { stopReplayTimer(); updateReplayUI(); });
  $('replayReset').addEventListener('click', () => { stopReplayTimer(); setReplayIndex(Math.max(0, Math.floor(state.candles.length * 0.25))); });
  $('replaySpeed').addEventListener('change', (event) => { state.replay.speed = Number(event.target.value); if (state.replay.playing) { stopReplayTimer(); startReplay(); } });
  els.replaySlider.addEventListener('input', (event) => { stopReplayTimer(); if (!state.replay.active) state.replay.active = true; setReplayIndex(Number(event.target.value) - 1); });
  $('alertType').addEventListener('change', updateAlertForm);
  $('alertForm').addEventListener('submit', createAlert);
  $('enableNotifications').addEventListener('click', requestBrowserNotifications);
  $('saveTelegram').addEventListener('click', saveTelegramSettings);
  $('testTelegram').addEventListener('click', testTelegram);
  $('saveWorkspace').addEventListener('click', saveWorkspace);
  $('importWorkspaceBtn').addEventListener('click', () => $('importWorkspace').click());
  $('importWorkspace').addEventListener('change', (event) => { const file = event.target.files?.[0]; if (file) importWorkspace(file); event.target.value = ''; });
  window.addEventListener('resize', resizeDrawingCanvas);
}
function init() {
  updateClock(); window.setInterval(updateClock, 1000);
  loadPreferences(); initEvents(); updateMarketUI(); updateIntervalUI();
  updateChartTypeSelection(); renderAlerts(); renderDrawingList(); updateAlertForm();
  if (createChart()) {
    resizeDrawingCanvas(); updateIndicators();
    loadData({ fit: true });
  }
  refreshTimer = window.setInterval(() => { if (!document.hidden && !state.replay.active) loadData(); }, 60000);
}

document.addEventListener('DOMContentLoaded', init, { once: true });
