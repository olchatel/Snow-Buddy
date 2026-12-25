// BC and Alberta snow pillows straight from the provinces, the same sources the Android app reads.
// NRCS gets these only as daily values, days late (in December 2026 BC stopped reaching it at all),
// so snow-data.mjs uses this for BC.json and AB.json and falls back to NRCS only if it fails.
//
// Output: the same region-file format as snow-data.mjs, in NRCS units (inches, °F) and station
// standard time (BC UTC-8, Alberta UTC-7), with ids like NRCS's ("1A03P:BC:MSNT") so saved
// favourites keep working. Hourly series cover the last 12 days, daily ones the last 31.
//
// Sources
//  BC: River Forecast Centre open data (Open Government Licence – British Columbia)
//      stations  DataBC WFS layer WHSE_WATER_MANAGEMENT.SSL_SNOW_ASWS_STNS_SP
//      hourly    SD.csv (depth, cm), SW.csv (SWE, mm), TA.csv (air temp, °C); UTC; current water year
//      medians   SW_DailyArchive.csv (daily SWE since 1967, mm): 1991–2020 when ≥ 10 years, else all years (≥ 5)
//  Alberta: Alberta Environment and Protected Areas, the WISKI service behind rivers.alberta.ca
//      SWE only (mm), every 15 min, MST. Depth is estimated in the app (SWE ÷ 0.30).
//      No medians: Alberta publishes only 25th/75th percentiles, and NRCS has none for these pillows.

const BC_DATA = 'https://www.env.gov.bc.ca/wsd/data_searches/snow/asws/data/';
const BC_WFS = 'https://openmaps.gov.bc.ca/geo/pub/wfs?service=WFS&version=2.0.0&request=GetFeature' +
  '&typeName=pub:WHSE_WATER_MANAGEMENT.SSL_SNOW_ASWS_STNS_SP&outputFormat=json&srsName=EPSG:4326';
const AB_SVC = 'https://rivers.alberta.ca/WiskiLiveDataService/RequestDynamicGraph';
const UA = 'SnowBuddy-data/1.0 (+https://olchatel.github.io/Snow-Buddy/)';

const H = 3600e3, D = 864e5, HOURLY_DAYS = 12;
const p2 = n => String(n).padStart(2, '0');
const fmtH = t => { const d = new Date(t); return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`; };
const fmtD = t => fmtH(t).slice(0, 10);
const ms = s => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10), +(s.slice(11, 13) || 0), +(s.slice(14, 16) || 0));
const r1 = v => Math.round(v * 10) / 10;
const median = a => { const s = a.slice().sort((x, y) => x - y), n = s.length; return n % 2 ? s[n >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2; };

async function get(url, opt = {}) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { ...opt, headers: { 'User-Agent': UA, ...(opt.headers || {}) }, signal: AbortSignal.timeout(120000) });
      if (!r.ok) throw new Error('HTTP ' + r.status + ' from ' + new URL(url).host);
      return await r.text();
    } catch (e) {
      if (i === 3) throw e;
      await new Promise(r => setTimeout(r, 3000 * i));
    }
  }
}

/* ---------------------------------------------------------------- shared builders */

/** readings [[t, v]] (station time, ms) → { b, v[] } with one slot per hour, last value in each hour */
function hourlySeries(rs, from) {
  const by = new Map();
  for (const [t, v] of rs) if (t >= from) by.set(Math.floor(t / H) * H, v);
  if (!by.size) return null;
  const hs = [...by.keys()].sort((a, b) => a - b), t0 = hs[0];
  const v = Array((hs[hs.length - 1] - t0) / H + 1).fill(null);
  for (const h of hs) v[(h - t0) / H] = by.get(h);
  return { b: fmtH(t0), v };
}

/** readings → one value per day for days b..b+n-1: last of the day, or the mean (temperature) */
function dailySeries(rs, b0, n, mean) {
  const acc = Array.from({ length: n }, () => []);
  for (const [t, v] of rs) { const i = Math.floor((t - b0) / D); if (i >= 0 && i < n) acc[i].push(v); }
  const out = acc.map(a => !a.length ? null : mean ? r1(a.reduce((x, y) => x + y, 0) / a.length) : a[a.length - 1]);
  return out.some(x => x != null) ? out : null;
}

/** station list + readings per id → region file */
function regionFile(stations, readings, opts) {
  const { now, days, medians = {}, peaks = {} } = opts;
  const b = fmtD(now + (1 - days) * D), b0 = ms(b);
  const file = { v: 1, t: now, src: opts.src, stations: [], hourly: {}, daily: {} };
  for (const s of stations) {
    const r = readings[s.id];
    if (!r) continue;
    const from = now + s.tz * H - HOURLY_DAYS * D;       // readings are in station time
    const h = {}, d = { b };
    for (const [k, mean] of [['SNWD', false], ['WTEQ', false], ['TOBS', true]]) {
      if (!r[k] || !r[k].length) continue;
      const hs = hourlySeries(r[k], from); if (hs) h[k] = hs;
      const ds = dailySeries(r[k], b0, days, mean); if (ds) d[k] = ds;
    }
    if (!Object.keys(h).length && Object.keys(d).length < 2) continue;   // nothing in the last month
    const m = medians[s.id];
    if (m) { const mv = Array.from({ length: days }, (_, i) => m(b0 + i * D)); if (mv.some(x => x != null)) d.mWTEQ = mv; }
    if (peaks[s.id]) d.peak = peaks[s.id];
    file.stations.push(s);
    if (Object.keys(h).length) file.hourly[s.id] = h;
    if (Object.keys(d).length > 1) file.daily[s.id] = d;
  }
  file.stations.sort((a, b) => a.n.localeCompare(b.n));
  return file;
}

/* ---------------------------------------------------------------- British Columbia */

/** BC "wide" CSV: DATE(UTC),<id name>,... → { id: [[t UTC ms, value]] } for rows at or after `from` */
export function parseWide(text, from = -Infinity, conv = Number) {
  const lines = text.split('\n');
  const ids = lines[0].trim().split(',').slice(1).map(c => c.trim().split(' ')[0]);
  const out = {};
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i].trim(); if (!l) continue;
    const c = l.split(','); if (c[0].length < 13) continue;
    const t = ms(c[0]); if (!(t >= from)) continue;
    for (let j = 1; j < c.length && j <= ids.length; j++) {
      if (c[j] === '') continue;
      const v = conv(+c[j]); if (v == null || !isFinite(v)) continue;
      (out[ids[j - 1]] ??= []).push([t, v]);
    }
  }
  return out;
}

/** SWE medians by calendar day from the daily archive: { id: { 'MM-DD': inches } } plus the median peak */
export function bcMedians(text) {
  const raw = parseWide(text, -Infinity, mm => (mm >= 0 && mm <= 5000 ? mm : null));
  const med = {}, peak = {};
  for (const [id, rs] of Object.entries(raw)) {
    const byDate = new Map();
    for (const [t, v] of rs) byDate.set(fmtD(t), v);                // last value of each day
    const collect = all => {
      const m = {};
      for (const [d, v] of byDate) {
        const y = +d.slice(0, 4), md = d.slice(5);
        if (md === '02-29' || (!all && (y < 1991 || y > 2020))) continue;
        (m[md] ??= []).push(v);
      }
      return m;
    };
    let m = collect(false);
    if (Math.max(0, ...Object.values(m).map(a => a.length)) < 10) m = collect(true);
    const o = {};
    for (const [md, a] of Object.entries(m)) if (a.length >= 5) o[md] = r1(median(a) / 25.4);
    if (!Object.keys(o).length) continue;
    med[id] = o;
    let best = null;
    for (const [md, v] of Object.entries(o)) if (!best || v > best[1]) best = [md, v];
    peak[id] = { month: +best[0].slice(0, 2), day: +best[0].slice(3), value: best[1] };
  }
  return { med, peak };
}

/** pure part, testable anywhere: WFS JSON + CSV texts → region file */
export function buildBC({ wfs, sd, sw, ta, archive }, now, days) {
  const TZ = -8, from = now - (days + 1) * D;
  const toPST = o => { for (const k in o) o[k] = o[k].map(([t, v]) => [t + TZ * H, v]); return o; };
  const depth = toPST(parseWide(sd, from, cm => (cm >= 0 && cm <= 1500 ? r1(cm / 2.54) : null)));
  const swe = toPST(parseWide(sw, from, mm => (mm >= 0 && mm <= 5000 ? r1(mm / 25.4) : null)));
  const temp = toPST(parseWide(ta, from, c => (c >= -60 && c <= 50 ? r1(c * 9 / 5 + 32) : null)));
  const stations = [], readings = {}, medians = {}, peaks = {};
  const arch = archive ? bcMedians(archive) : { med: {}, peak: {} };
  for (const f of wfs.features || []) {
    const p = f.properties || {};
    if (!/^active$/i.test(String(p.STATUS || '').trim()) || !p.LOCATION_ID || p.LATITUDE == null || p.LONGITUDE == null) continue;
    const loc = String(p.LOCATION_ID).trim(), id = loc + ':BC:MSNT';
    stations.push({ id, n: String(p.LOCATION_NAME || loc).trim(), r: 'BC', net: 'MSNT', e: Math.round((+p.ELEVATION || 0) * 3.28084), lat: +p.LATITUDE, lon: +p.LONGITUDE, tz: TZ });
    readings[id] = { SNWD: depth[loc], WTEQ: swe[loc], TOBS: temp[loc] };
    const m = arch.med[loc];
    if (m) medians[id] = t => m[fmtD(t).slice(5)] ?? null;
    if (arch.peak[loc]) peaks[id] = arch.peak[loc];
  }
  return regionFile(stations, readings, { now, days, medians, peaks, src: 'BC River Forecast Centre' });
}

async function bcRegion(now, days) {
  const [wfs, sd, sw, ta] = await Promise.all([
    get(BC_WFS).then(JSON.parse), get(BC_DATA + 'SD.csv'), get(BC_DATA + 'SW.csv'), get(BC_DATA + 'TA.csv')]);
  let archive = null, note = '';
  try { archive = await get(BC_DATA + 'SW_DailyArchive.csv'); } catch (e) { note = 'no medians: ' + e.message; }
  return { file: buildBC({ wfs, sd, sw, ta, archive }, now, days), note };
}

/* ---------------------------------------------------------------- Alberta */

// Station list as in the Android app (AbSnowApi.kt): id, name, lat, lon, elevation (m), WISKI series ids
const AB = [
  ['05AA809', 'Gardiner Creek', 49.35994, -114.51824, 1961, '235384042', '295119042', '295130042', '388059042'],
  ['05AA817', 'South Racehorse Creek', 49.79014, -114.61199, 1943, '235433042', '295120042', '295131042', '388060042'],
  ['05AB814', 'Sentinel Peak', 50.25260, -114.46518, 1925, '481076042', '481132042', '481120042', '481085042'],
  ['05AD803', 'Akamina Pass 2', 49.02728, -114.05294, 1810, '412113042', '412117042', '412142042', '412107042'],
  ['05BB803', 'Sunshine Village', 51.07745, -115.78159, 2183, '235482042', '295122042', '295133042', '388062042'],
  ['05BF824', 'Three Isle Lake', 50.63259, -115.28129, 2190, '235531042', '295123042', '295134042', '388063042'],
  ['05BJ805', 'Little Elbow Summit', 50.70549, -114.99001, 2152, '235580042', '295124042', '295135042', '388064042'],
  ['05BL811', 'Lost Creek South', 50.17041, -114.71437, 2142, '235629042', '295125042', '295136042', '388065042'],
  ['05BL812', 'Mount Odlum', 50.48565, -114.91416, 2092, '235678042', '295126042', '295137042', '388066042'],
  ['05CA805', 'Skoki Lodge', 51.54216, -116.06097, 2092, '235727042', '295127042', '295138042', '388067042'],
  ['05DA807', 'Whiterabbit Creek', 51.98167, -116.16898, 2155, '439222042', '439201042', '439239042', '439197042'],
  ['05DB802', 'Limestone Ridge', 51.89423, -115.38457, 1980, '235776042', '345774042', '345775042', '388068042'],
  ['05DD804', 'Southesk', 52.67083, -117.22556, 2340, '235825042', '345776042', '345777042', '388069042'],
  ['07BB811', 'Paddle Headwaters', 53.86889, -115.54306, 879, '235874042', '345778042', '345779042', '388070042'],
  ['07BB814', 'Twin Lakes', 54.05889, -114.79472, 648, '235923042', '345780042', '345781042', '388071042'],
  ['07BH801', 'House Mountain Lookout', 55.04730, -115.60160, 1172, '235972042', '345782042', '345783042', '388072042'],
  ['07CE801', 'Gordon Lake Lookout', 56.61944, -110.49444, 518, '236021042', '345784042', '345785042', '388073042'],
];

/** the WISKI answer (a JSON array, often wrapped once more as a string) → SWE readings [[t MST ms, inches]] */
export function parseAB(text) {
  let v = JSON.parse(text);
  if (typeof v === 'string') v = v ? JSON.parse(v) : [];
  if (!Array.isArray(v)) return [];
  const cur = v.find(s => /Corrected|Seasonal/i.test(s.ts_name || ''));
  return (cur?.data || []).filter(p => p && p[1] != null && p[1] >= 0 && p[1] <= 5000).map(p => [ms(p[0]), r1(p[1] / 25.4)]);
}

async function abRegion(now, days) {
  const TZ = -7, start = new Date(now - (days + 1) * D).toISOString(), end = new Date(now).toISOString();
  const stations = [], readings = {};
  let failed = 0, next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < AB.length) {
      const [loc, n, lat, lon, elev, TsId, Pct25, Pct75, SecRiver] = AB[next++], id = loc + ':AB:MSNT';
      stations.push({ id, n, r: 'AB', net: 'MSNT', e: Math.round(elev * 3.28084), lat, lon, tz: TZ });
      const body = JSON.stringify({ timeSeriesGraphRequest: { TsId, Pct25, Pct75, SecRiver, StationNumber: loc, StationType: 'M', DataType: 'SW', Orientation: 'Landscape', Prefix: 'Yearly', start, end } });
      try { readings[id] = { WTEQ: parseAB(await get(AB_SVC, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })) }; }
      catch (e) { failed++; }
    }
  }));
  if (failed === AB.length) throw new Error('every Alberta request failed');
  const note = failed ? `${failed} of ${AB.length} station requests failed` : '';
  return { file: regionFile(stations, readings, { now, days, src: 'Alberta Environment and Protected Areas' }), note };
}

/** BC or AB region file from the province, or an error (the caller then uses NRCS) */
export async function canadaRegion(r, { now, days }) {
  const res = r === 'BC' ? await bcRegion(now, days) : await abRegion(now, days);
  if (!Object.keys(res.file.hourly).length) throw new Error('no recent readings');
  return res;
}
