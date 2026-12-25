// Usage: node snow-data.mjs <folder>. Writes <region>.json for each state/province, plus index.json.
// US states come from NRCS. BC and Alberta come straight from the provinces (canada.mjs), hourly;
// NRCS's late daily copy of them is used only if that fails.
// A region is written only if every request for it worked; otherwise its previous file is left in place.
//
// Region file: { v:1, t:<download time, ms>,
//   stations: [{ id, n, r, net, e, lat, lon, tz }],
//   hourly: { <id>: { SNWD:{ b, v }, ... } }   b = first reading, "YYYY-MM-DD HH:mm" station time; v = one value per hour, null = none
//   daily:  { <id>: { b, SNWD:[], WTEQ:[], TOBS:[], mSNWD:[], mWTEQ:[], peak:{month,day,value} } }   b = "YYYY-MM-DD"; one value per day; m* = medians
// }
import { writeFileSync, mkdirSync, existsSync, appendFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { canadaRegion } from './canada.mjs';

const API = process.env.NRCS_API || 'https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/';
const DIR = process.argv[2] || 'out';
const H = 3600e3, D = 864e5, DAYS = 31, now = Date.now();
const day = n => new Date(now + n * D).toISOString().slice(0, 10);
const ms = s => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10), +(s.slice(11, 13) || 0), +(s.slice(14, 16) || 0));
const chunk = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
let retries = 0;

async function getJSON(path) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(API + path, { signal: AbortSignal.timeout(90000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) {
      if (i === 3) throw e;
      retries++;
      await new Promise(r => setTimeout(r, 3000 * i));
    }
  }
}
const why = e => e.message + (e.cause ? ' (' + (e.cause.code || e.cause.message) + ')' : '');

function hourlySeries(values) {
  const v = values.filter(x => x.value != null);
  if (!v.length) return null;
  const t0 = ms(v[0].date), out = [];
  for (const x of v) out[Math.round((ms(x.date) - t0) / H)] = x.value;
  return { b: v[0].date, v: Array.from(out, x => x ?? null) };
}

async function region(r, list) {
  const file = { v: 1, t: Date.now(), stations: list, hourly: {}, daily: {} };
  const us = list.filter(s => s.net !== 'MSNT').map(s => s.id);
  for (const ids of chunk(us, 30)) {
    for (const rec of await getJSON(`data?stationTriplets=${ids.join(',')}&elements=SNWD,WTEQ,TOBS,WSPDV,WDIRV&duration=HOURLY&beginDate=${day(-11)}%2000:00&endDate=${day(1)}%2023:59`)) {
      const o = {};
      for (const el of rec.data || []) { const s = hourlySeries(el.values || []); if (s) o[el.stationElement.elementCode] = s; }
      if (Object.keys(o).length) file.hourly[rec.stationTriplet] = o;
    }
  }
  const b = day(1 - DAYS), b0 = ms(b);
  for (const ids of chunk(list.map(s => s.id), 60)) {
    for (const rec of await getJSON(`data?stationTriplets=${ids.join(',')}&elements=SNWD,WTEQ,TOBS&duration=DAILY&beginDate=${b}&endDate=${day(0)}&centralTendencyType=MEDIAN`)) {
      const o = { b };
      for (const el of rec.data || []) {
        const code = el.stationElement.elementCode, v = Array(DAYS).fill(null), m = Array(DAYS).fill(null);
        for (const x of el.values || []) {
          const i = Math.round((ms(x.date.slice(0, 10)) - b0) / D);
          if (i >= 0 && i < DAYS) { v[i] = x.value ?? null; m[i] = x.median ?? null; }
        }
        if (v.some(x => x != null)) o[code] = v;
        if (m.some(x => x != null)) o['m' + code] = m;
        const pk = code === 'WTEQ' && el.timingCentralTendencies?.medianPeak;
        if (pk) o.peak = pk;
      }
      if (Object.keys(o).length > 1) file.daily[rec.stationTriplet] = o;
    }
  }
  if (!Object.keys(file.hourly).length && !Object.keys(file.daily).length) throw new Error('no readings returned');
  return file;
}

const lines = [], bad = [];
let total = 0;
try {
  mkdirSync(DIR, { recursive: true });
  const j = await getJSON('stations?stationTriplets=*:*:SNTL,*:*:SNTLT,*:BC:MSNT,*:AB:MSNT&activeOnly=true&returnForecastPointMetadata=false&returnReservoirMetadata=false&returnStationElements=false');
  const by = {};
  for (const x of j) {
    if (x.latitude == null || x.longitude == null) continue;
    (by[x.stateCode] ??= []).push({ id: x.stationTriplet, n: String(x.name || '').trim(), r: x.stateCode, net: x.networkCode, e: Math.round(+x.elevation || 0), lat: +x.latitude, lon: +x.longitude, tz: x.dataTimeZone != null ? +x.dataTimeZone : -8 });
  }
  for (const r of ['BC', 'AB']) by[r] ??= [];      // kept even if NRCS stops listing them
  const todo = Object.keys(by).sort();
  if (!todo.length) throw new Error('the station list is empty');
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < todo.length) {
      const r = todo[next++];
      by[r].sort((a, b) => a.n.localeCompare(b.n));
      try {
        let f = null, from = 'NRCS';
        if (r === 'BC' || r === 'AB') {
          try {
            const c = await canadaRegion(r, { now, days: DAYS });
            f = c.file; from = f.src + (c.note ? ` (${c.note})` : '');
          } catch (e) { from = `NRCS daily, because ${r} direct failed: ${why(e)}`; }
        }
        f ??= await region(r, by[r]);
        const s = JSON.stringify(f), gz = gzipSync(s).length;
        writeFileSync(join(DIR, r + '.json'), s);
        total += gz;
        lines.push(`- ${r}: ${f.stations.length} stations, ${Object.keys(f.hourly).length} hourly, ${Object.keys(f.daily).length} daily, ${Math.round(gz / 1000)} kB${r === 'BC' || r === 'AB' ? ', from ' + from : ''}`);
      } catch (e) { bad.push(r); lines.push(`- ${r}: FAILED, previous file kept: ${why(e)}`); }
    }
  }));
  if (bad.length === todo.length) throw new Error('every region failed');
  writeFileSync(join(DIR, 'index.json'), JSON.stringify({ v: 1, t: now, regions: todo.filter(r => existsSync(join(DIR, r + '.json'))) }));
  lines.sort();
  lines.push(`- Total ${(total / 1e6).toFixed(2)} MB compressed, ${retries} retries, ${Math.round((Date.now() - now) / 1000)} s`);
} catch (e) { lines.push('- Stopped, nothing published: ' + why(e)); process.exitCode = 1; }
console.log(lines.join('\n'));
if (bad.length) console.log('::warning::Regions not updated: ' + bad.join(', '));
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, '## Snow data\n\n' + lines.join('\n') + '\n');
