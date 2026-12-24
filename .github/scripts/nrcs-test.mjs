// Makes the same NRCS requests as index.html, for all regions, and reports speed, failures and size.
import { gzipSync } from 'node:zlib';
import { appendFileSync } from 'node:fs';

const API = process.env.NRCS_API || 'https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/';
const DAY = 864e5, now = Date.now();
const day = n => new Date(now + n * DAY).toISOString().slice(0, 10);
const chunk = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
const lines = [];
const say = s => { console.log(s); lines.push(s); };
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

const out = {};
let failed = 0;
async function load(name, ids, size, query) {
  const parts = chunk(ids, size), t = Date.now(), got = new Set();
  let next = 0, bad = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < parts.length) {
      const part = parts[next++];
      try {
        for (const rec of await getJSON('data?stationTriplets=' + part.join(',') + query)) {
          for (const el of rec.data || []) {
            const v = (el.values || []).filter(x => x.value != null);
            if (!v.length) continue;
            got.add(rec.stationTriplet);
            (out[rec.stationTriplet] ??= {})[name + ':' + el.stationElement.elementCode] =
              v.map(x => x.median == null ? [x.date, x.value] : [x.date, x.value, x.median]);
          }
        }
      } catch (e) { bad++; console.log(`${name}: request failed: ${why(e)}`); }
    }
  }));
  failed += bad;
  say(`- ${name}: ${got.size} of ${ids.length} stations have data, ${parts.length - bad} of ${parts.length} requests OK, ${((Date.now() - t) / 1000).toFixed(1)} s`);
  if (ids.length && !got.size) failed++;
}

try {
  const t = Date.now();
  const st = await getJSON('stations?stationTriplets=*:*:SNTL,*:*:SNTLT,*:BC:MSNT,*:AB:MSNT&activeOnly=true&returnForecastPointMetadata=false&returnReservoirMetadata=false&returnStationElements=false');
  const us = st.filter(s => s.networkCode !== 'MSNT').map(s => s.stationTriplet);
  const ca = st.filter(s => s.networkCode === 'MSNT').map(s => s.stationTriplet);
  say(`- Station list: ${us.length} US, ${ca.length} Canada, ${((Date.now() - t) / 1000).toFixed(1)} s`);
  if (!us.length) throw new Error('station list is empty');
  await load('US hourly', us, 30, `&elements=SNWD,WTEQ,TOBS,WSPDV,WDIRV&duration=HOURLY&beginDate=${day(-11)}%2000:00&endDate=${day(1)}%2023:59`);
  await load('US medians', us, 60, `&elements=WTEQ&duration=DAILY&beginDate=${day(-4)}&endDate=${day(0)}&centralTendencyType=MEDIAN`);
  await load('Canada daily', ca, 60, `&elements=SNWD,WTEQ,TOBS&duration=DAILY&beginDate=${day(-12)}&endDate=${day(0)}&centralTendencyType=MEDIAN`);
  const json = JSON.stringify(out);
  say(`- Size of all readings: ${(json.length / 1e6).toFixed(1)} MB, ${(gzipSync(json).length / 1e6).toFixed(2)} MB compressed`);
  say(`- Retries needed: ${retries}`);
} catch (e) { failed++; say('- Stopped: ' + why(e)); }

const verdict = failed ? 'FAILED: see the details' : 'PASSED: GitHub can reach NRCS and get everything';
console.log(verdict);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## ${verdict}\n\n${lines.join('\n')}\n`);
process.exitCode = failed ? 1 : 0;
