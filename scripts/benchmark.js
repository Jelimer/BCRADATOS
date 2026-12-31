#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { pathToFileURL } = require('node:url');

const ROOT_DIR = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = { out: null, compare: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out' && argv[i + 1]) {
      args.out = path.resolve(process.cwd(), argv[++i]);
    } else if (argv[i] === '--compare' && argv[i + 1]) {
      args.compare = path.resolve(process.cwd(), argv[++i]);
    }
  }
  return args;
}

function round2(n) {
  return Number((Number(n) || 0).toFixed(2));
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarizeMs(values) {
  const clean = values.map((v) => round2(v));
  const sorted = [...clean].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    samplesMs: clean,
    avgMs: sorted.length ? round2(sum / sorted.length) : 0,
    minMs: sorted.length ? sorted[0] : 0,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    maxMs: sorted.length ? sorted[sorted.length - 1] : 0
  };
}

function httpGetRaw(urlStr, headers = {}) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const u = new URL(urlStr);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: 'GET',
        headers
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const latencyMs = round2(performance.now() - t0);
          const wireBuf = Buffer.concat(chunks);
          const encoding = String(res.headers['content-encoding'] || '').toLowerCase();
          let decodedBuf = wireBuf;
          if (wireBuf.length > 0) {
            try {
              if (encoding === 'gzip') decodedBuf = zlib.gunzipSync(wireBuf);
              else if (encoding === 'deflate') decodedBuf = zlib.inflateSync(wireBuf);
            } catch (_) {
              decodedBuf = wireBuf;
            }
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            latencyMs,
            wireBytes: wireBuf.length,
            rawBytes: decodedBuf.length,
            text: decodedBuf.toString('utf8')
          });
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(30000, () => {
      req.destroy(new Error(`Timeout GET ${urlStr}`));
    });
    req.end();
  });
}

// ============================================================================
// Phase A: Cold Start (5 fresh Node subprocesses)
// ============================================================================
function measureColdStart(runs = 5) {
  const samples = [];
  const script = [
    'const { performance } = require("node:perf_hooks");',
    'const t0 = performance.now();',
    'require("./server");',
    'const t1 = performance.now();',
    'console.log(JSON.stringify({ ms: t1 - t0 }));',
    'process.exit(0);'
  ].join(' ');

  for (let i = 0; i < runs; i++) {
    const res = spawnSync(process.execPath, ['-e', script], {
      cwd: ROOT_DIR,
      encoding: 'utf8',
      timeout: 15000
    });
    if (res.status !== 0) {
      throw new Error(`Cold start run ${i + 1} failed: ${res.stderr || res.stdout}`);
    }
    const lines = String(res.stdout || '').trim().split(/\r?\n/).filter(Boolean);
    const jsonLine = [...lines].reverse().find((l) => l.trim().startsWith('{'));
    if (!jsonLine) {
      throw new Error(`Cold start run ${i + 1} produced no JSON output: ${res.stdout}`);
    }
    const parsed = JSON.parse(jsonLine);
    samples.push(parsed.ms);
  }

  const stats = summarizeMs(samples);
  return {
    runs,
    samplesMs: stats.samplesMs,
    avgMs: stats.avgMs,
    p50Ms: stats.p50Ms,
    p95Ms: stats.p95Ms,
    minMs: stats.minMs,
    maxMs: stats.maxMs
  };
}

// ============================================================================
// Phase B: Concurrent Burst (10 parallel GETs against 120ms delayed INDEC mock)
// ============================================================================
async function measureConcurrentBurst(concurrency = 10, upstreamDelayMs = 120) {
  let upstreamCalls = 0;

  const mockUpstream = http.createServer((req, res) => {
    upstreamCalls++;
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            ['2026-01-01', 0.022],
            ['2026-02-01', 0.024],
            ['2026-03-01', 0.025]
          ],
          meta: [
            { field: { id: 'indice_tiempo' } },
            { field: { id: '145.3_INGNACNAL_DICI_M_15' } }
          ],
          count: 3
        })
      );
    }, upstreamDelayMs);
  });

  await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
  const mockPort = mockUpstream.address().port;

  try {
    const childCode = `
      const http = require('node:http');
      const { performance } = require('node:perf_hooks');
      const app = require('./server');
      const { cacheService } = require('./services/cacheService');

      (async () => {
        cacheService.clear();
        const server = http.createServer(app);
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const port = server.address().port;
        const url = 'http://127.0.0.1:' + port + '/api/indec/series?ids=145.3_INGNACNAL_DICI_M_15&limit=5';

        const burstT0 = performance.now();
        const results = await Promise.all(
          Array.from({ length: ${concurrency} }, async () => {
            const t0 = performance.now();
            const resp = await fetch(url);
            await resp.text();
            return {
              status: resp.status,
              xCache: resp.headers.get('x-cache') || 'NONE',
              ms: performance.now() - t0
            };
          })
        );
        const totalBurstMs = performance.now() - burstT0;

        server.closeAllConnections?.();
        await new Promise((r) => server.close(r));
        cacheService.destroy();
        console.log(JSON.stringify({ totalBurstMs, results }));
        process.exit(0);
      })().catch((err) => {
        console.error(err);
        process.exit(1);
      });
    `;

    const childRes = await new Promise((resolve, reject) => {
      const proc = spawn(process.execPath, ['-e', childCode], {
        cwd: ROOT_DIR,
        env: {
          ...process.env,
          INDEC_SERIES_BASE: `http://127.0.0.1:${mockPort}/series/`,
          INDEC_API_TOKEN: ''
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let out = '';
      let err = '';
      proc.stdout.on('data', (d) => (out += d.toString()));
      proc.stderr.on('data', (d) => (err += d.toString()));
      proc.on('exit', (code) => {
        if (code !== 0) return reject(new Error(`Burst child exited ${code}: ${err || out}`));
        const lines = out.trim().split(/\r?\n/).filter(Boolean);
        const jsonLine = [...lines].reverse().find((l) => l.trim().startsWith('{'));
        if (!jsonLine) return reject(new Error(`Burst child produced no JSON: ${out}`));
        resolve(JSON.parse(jsonLine));
      });
    });

    const latencies = childRes.results.map((r) => r.ms);
    const stats = summarizeMs(latencies);
    const xCacheCounts = { MISS: 0, HIT: 0, COALESCED: 0, BYPASS: 0, OTHER: 0 };
    const statusCounts = {};
    for (const r of childRes.results) {
      const xc = String(r.xCache || 'OTHER').toUpperCase();
      if (Object.prototype.hasOwnProperty.call(xCacheCounts, xc)) xCacheCounts[xc]++;
      else xCacheCounts.OTHER++;
      statusCounts[r.status] = (statusCounts[r.status] || 0) + 1;
    }

    return {
      concurrency,
      upstreamDelayMs,
      upstreamCalls,
      totalBurstMs: round2(childRes.totalBurstMs),
      p50Ms: stats.p50Ms,
      p95Ms: stats.p95Ms,
      minMs: stats.minMs,
      maxMs: stats.maxMs,
      statusCounts,
      xCacheCounts
    };
  } finally {
    mockUpstream.closeAllConnections?.();
    await new Promise((r) => mockUpstream.close(r));
  }
}

// ============================================================================
// Phase C: BYMA Degraded Flow (sequential uncached calls on ephemeral server)
// ============================================================================
async function measureBymaDegradedFlow(baseUrl, cacheService) {
  cacheService.delete('GET:/api/byma/panel/public-bonds');
  cacheService.delete('GET:/api/byma/bond-info/AL30');
  cacheService.delete('GET:/api/byma/historico/AL30');

  const panelRes = await httpGetRaw(`${baseUrl}/api/byma/panel/public-bonds`, {
    'Accept-Encoding': 'gzip'
  });
  let panelJson = {};
  try { panelJson = JSON.parse(panelRes.text); } catch (_) {}
  const panelData = Array.isArray(panelJson.data) ? panelJson.data : [];

  const bondInfoRes = await httpGetRaw(`${baseUrl}/api/byma/bond-info/AL30`, {
    'Accept-Encoding': 'gzip'
  });
  let bondInfoJson = {};
  try { bondInfoJson = JSON.parse(bondInfoRes.text); } catch (_) {}

  const historicoRes = await httpGetRaw(`${baseUrl}/api/byma/historico/AL30`, {
    'Accept-Encoding': 'gzip'
  });
  let historicoJson = {};
  try { historicoJson = JSON.parse(historicoRes.text); } catch (_) {}

  const totalFlowMs = round2(panelRes.latencyMs + bondInfoRes.latencyMs + historicoRes.latencyMs);

  return {
    panelPublicBonds: {
      status: panelRes.status,
      latencyMs: panelRes.latencyMs,
      rawBytes: panelRes.rawBytes,
      gzipBytes: panelRes.wireBytes,
      xCache: panelRes.headers['x-cache'] || null,
      isFallback: Boolean(panelJson.isFallback),
      marketOpen: Boolean(panelJson.marketOpen),
      bondCount: panelData.length,
      hasTechnicalSheetInPanel: panelData.some((b) => b && b.technicalSheet !== undefined),
      hasHistoricalSeriesInPanel: panelData.some((b) => b && b.historicalSeries !== undefined)
    },
    bondInfoAL30: {
      status: bondInfoRes.status,
      latencyMs: bondInfoRes.latencyMs,
      rawBytes: bondInfoRes.rawBytes,
      gzipBytes: bondInfoRes.wireBytes,
      xCache: bondInfoRes.headers['x-cache'] || null,
      isFallback: Boolean(bondInfoJson.isFallback)
    },
    historicoAL30: {
      status: historicoRes.status,
      latencyMs: historicoRes.latencyMs,
      rawBytes: historicoRes.rawBytes,
      gzipBytes: historicoRes.wireBytes,
      xCache: historicoRes.headers['x-cache'] || null,
      isFallback: Boolean(historicoJson.isFallback)
    },
    totalFlowMs
  };
}

// ============================================================================
// Phase D: Static Asset Headers & Conditional Revalidation
// ============================================================================
async function measureStaticRevalidation(baseUrl) {
  const routes = ['/', '/style.css', '/app.js'];
  const report = {};

  for (const route of routes) {
    const first = await httpGetRaw(`${baseUrl}${route}`, { 'Accept-Encoding': 'gzip' });
    const etag = first.headers.etag || '';
    const condHeaders = { 'Accept-Encoding': 'gzip' };
    if (etag) condHeaders['If-None-Match'] = etag;
    const second = await httpGetRaw(`${baseUrl}${route}`, condHeaders);

    report[route] = {
      status: first.status,
      cacheControl: first.headers['cache-control'] || '',
      pragma: first.headers.pragma || null,
      etag,
      rawBytes: first.rawBytes,
      gzipBytes: first.wireBytes,
      conditionalStatus: second.status,
      conditionalWireBytes: second.wireBytes
    };
  }

  return report;
}

// ============================================================================
// Phase E1: Frontend Algorithmic Microbenchmarks (with output equivalence check)
// ============================================================================
function measureFrontendMicrobenchmarks() {
  // 1. INDEC EMAE 1,000-point benchmark (findIndex vs Map, localeCompare vs lexicographic)
  const N_INDEC = 1000;
  const parsedDataUnsorted = [];
  const startYear = 1943;
  for (let i = N_INDEC - 1; i >= 0; i--) {
    const y = startYear + Math.floor(i / 12);
    const m = String((i % 12) + 1).padStart(2, '0');
    parsedDataUnsorted.push({
      date: `${y}-${m}-01`,
      '143.3_NO_PR_2004_A_21': 100 + Math.sin(i * 0.05) * 20 + i * 0.1
    });
  }
  const parsedData = [...parsedDataUnsorted].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const chartData = parsedData;

  const findIndexSamples = [];
  const mapLookupSamples = [];
  let refFindIndex = null;
  let refMapLookup = null;

  for (let it = 0; it < 20; it++) {
    const t0 = performance.now();
    const res1 = chartData.map((d) => {
      const fullIdx = parsedData.findIndex((x) => x.date === d.date);
      if (fullIdx >= 12) {
        const act = parsedData[fullIdx]['143.3_NO_PR_2004_A_21'];
        const prev = parsedData[fullIdx - 12]['143.3_NO_PR_2004_A_21'];
        return prev > 0 ? ((act - prev) / prev) * 100 : 0;
      }
      return 0;
    });
    findIndexSamples.push(performance.now() - t0);
    if (!refFindIndex) refFindIndex = res1;

    const t1 = performance.now();
    const indexByDate = new Map();
    for (let i = 0; i < parsedData.length; i++) {
      indexByDate.set(parsedData[i].date, i);
    }
    const res2 = chartData.map((d) => {
      const fullIdx = indexByDate.get(d.date);
      if (fullIdx !== undefined && fullIdx >= 12) {
        const act = parsedData[fullIdx]['143.3_NO_PR_2004_A_21'];
        const prev = parsedData[fullIdx - 12]['143.3_NO_PR_2004_A_21'];
        return prev > 0 ? ((act - prev) / prev) * 100 : 0;
      }
      return 0;
    });
    mapLookupSamples.push(performance.now() - t1);
    if (!refMapLookup) refMapLookup = res2;
  }

  const emaeEquivalent =
    refFindIndex.length === refMapLookup.length &&
    refFindIndex.every((v, idx) => Math.abs(v - refMapLookup[idx]) < 1e-12);
  if (!emaeEquivalent) throw new Error('INDEC EMAE microbenchmark equivalence check failed');

  const localeSortSamples = [];
  const lexSortSamples = [];
  let refLocaleSorted = null;
  let refLexSorted = null;

  for (let it = 0; it < 20; it++) {
    const a = parsedDataUnsorted.map((x) => ({ ...x }));
    const t0 = performance.now();
    a.sort((x, y) => x.date.localeCompare(y.date));
    localeSortSamples.push(performance.now() - t0);
    if (!refLocaleSorted) refLocaleSorted = a.map((x) => x.date);

    const b = parsedDataUnsorted.map((x) => ({ ...x }));
    const t1 = performance.now();
    b.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
    lexSortSamples.push(performance.now() - t1);
    if (!refLexSorted) refLexSorted = b.map((x) => x.date);
  }

  const sortEquivalent = refLocaleSorted.every((d, idx) => d === refLexSorted[idx]);
  if (!sortEquivalent) throw new Error('INDEC sort microbenchmark equivalence check failed');

  // 2. BCRA Chart Prep 5,000 points (multi-pass vs single-pass)
  const N_BCRA = 5000;
  const filteredData = Array.from({ length: N_BCRA }, (_, i) => {
    const dt = new Date(Date.UTC(2010, 0, 1 + i));
    return {
      date: dt.toISOString().slice(0, 10),
      value: 1000 + Math.sin(i * 0.03) * 400 + i * 0.25
    };
  });
  const formatDate = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
  const primaryColor = '#e31775';

  const multiPassSamples = [];
  const singlePassSamples = [];
  let refMulti = null;
  let refSingle = null;

  for (let it = 0; it < 50; it++) {
    const t0 = performance.now();
    const labels1 = filteredData.map((d) => formatDate(d.date));
    const datasetValues1 = filteredData.map((d) => d.value);
    let maxIdx1 = -1, minIdx1 = -1, maxVal1 = -Infinity, minVal1 = Infinity;
    filteredData.forEach((d, idx) => {
      if (d.value > maxVal1) { maxVal1 = d.value; maxIdx1 = idx; }
      if (d.value < minVal1) { minVal1 = d.value; minIdx1 = idx; }
    });
    const pointRadii1 = datasetValues1.map((_, idx) => (idx === maxIdx1 || idx === minIdx1) ? 7 : (datasetValues1.length > 80 ? 0 : 3.5));
    const pointBg1 = datasetValues1.map((_, idx) => (idx === maxIdx1 || idx === minIdx1) ? '#ffd60a' : primaryColor);
    const pointBorder1 = datasetValues1.map(() => '#ffffff');
    const pointHover1 = datasetValues1.map((_, idx) => (idx === maxIdx1 || idx === minIdx1) ? 9 : 6);
    const pointBorderW1 = datasetValues1.map((_, idx) => (idx === maxIdx1 || idx === minIdx1) ? 2.5 : 1);
    multiPassSamples.push(performance.now() - t0);
    if (!refMulti) refMulti = { labels: labels1, values: datasetValues1, maxIdx: maxIdx1, minIdx: minIdx1, pointRadii: pointRadii1, pointBg: pointBg1, pointBorder: pointBorder1, pointHover: pointHover1, pointBorderW: pointBorderW1 };

    const t1 = performance.now();
    const len = filteredData.length;
    const labels2 = new Array(len);
    const datasetValues2 = new Array(len);
    const pointRadii2 = new Array(len);
    const pointBg2 = new Array(len);
    const pointBorder2 = new Array(len);
    const pointHover2 = new Array(len);
    const pointBorderW2 = new Array(len);
    const defaultRadius = len > 80 ? 0 : 3.5;
    let maxIdx2 = -1, minIdx2 = -1, maxVal2 = -Infinity, minVal2 = Infinity;

    for (let i = 0; i < len; i++) {
      const d = filteredData[i];
      const v = d.value;
      labels2[i] = formatDate(d.date);
      datasetValues2[i] = v;
      if (v > maxVal2) { maxVal2 = v; maxIdx2 = i; }
      if (v < minVal2) { minVal2 = v; minIdx2 = i; }
      pointRadii2[i] = defaultRadius;
      pointBg2[i] = primaryColor;
      pointBorder2[i] = '#ffffff';
      pointHover2[i] = 6;
      pointBorderW2[i] = 1;
    }
    if (maxIdx2 !== -1) {
      pointRadii2[maxIdx2] = 7; pointBg2[maxIdx2] = '#ffd60a'; pointHover2[maxIdx2] = 9; pointBorderW2[maxIdx2] = 2.5;
    }
    if (minIdx2 !== -1) {
      pointRadii2[minIdx2] = 7; pointBg2[minIdx2] = '#ffd60a'; pointHover2[minIdx2] = 9; pointBorderW2[minIdx2] = 2.5;
    }
    singlePassSamples.push(performance.now() - t1);
    if (!refSingle) refSingle = { labels: labels2, values: datasetValues2, maxIdx: maxIdx2, minIdx: minIdx2, pointRadii: pointRadii2, pointBg: pointBg2, pointBorder: pointBorder2, pointHover: pointHover2, pointBorderW: pointBorderW2 };
  }

  const bcraEquivalent =
    refMulti.maxIdx === refSingle.maxIdx &&
    refMulti.minIdx === refSingle.minIdx &&
    refMulti.labels[0] === refSingle.labels[0] &&
    refMulti.labels[N_BCRA - 1] === refSingle.labels[N_BCRA - 1] &&
    refMulti.pointRadii.every((r, i) => r === refSingle.pointRadii[i]) &&
    refMulti.pointBg.every((c, i) => c === refSingle.pointBg[i]);
  if (!bcraEquivalent) throw new Error('BCRA chart prep microbenchmark equivalence check failed');

  const fiStats = summarizeMs(findIndexSamples);
  const mlStats = summarizeMs(mapLookupSamples);
  const lcStats = summarizeMs(localeSortSamples);
  const lxStats = summarizeMs(lexSortSamples);
  const mpStats = summarizeMs(multiPassSamples);
  const spStats = summarizeMs(singlePassSamples);

  return {
    indecEmae1000: {
      points: N_INDEC,
      iterations: 20,
      equivalent: emaeEquivalent && sortEquivalent,
      findIndexPatternMs: { avgMs: fiStats.avgMs, p50Ms: fiStats.p50Ms, p95Ms: fiStats.p95Ms },
      mapLookupPatternMs: { avgMs: mlStats.avgMs, p50Ms: mlStats.p50Ms, p95Ms: mlStats.p95Ms },
      localeCompareSortMs: { avgMs: lcStats.avgMs, p95Ms: lcStats.p95Ms },
      lexicographicSortMs: { avgMs: lxStats.avgMs, p95Ms: lxStats.p95Ms }
    },
    bcraChartPrep5000: {
      points: N_BCRA,
      iterations: 50,
      equivalent: bcraEquivalent,
      multiPassPatternMs: { avgMs: mpStats.avgMs, p50Ms: mpStats.p50Ms, p95Ms: mpStats.p95Ms },
      singlePassPatternMs: { avgMs: spStats.avgMs, p50Ms: spStats.p50Ms, p95Ms: spStats.p95Ms }
    }
  };
}

// ============================================================================
// Phase E2: Chrome Headless + Node 22 Native WebSocket CDP
// ============================================================================
function findBrowserExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket open timeout')), 10000);
      this.ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      this.ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket error: ${err.message || err.type}`));
      });
    });

    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
          else entry.resolve(msg.result);
        }
      } else if (msg.method) {
        const handlers = this.listeners.get(msg.method);
        if (handlers) {
          for (const h of handlers) h(msg.params);
        }
      }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout waiting for ${method}`));
      }, 20000);
      this.pending.set(id, {
        method,
        resolve: (res) => { clearTimeout(timer); resolve(res); },
        reject: (err) => { clearTimeout(timer); reject(err); }
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  waitForEvent(method, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.get(method)?.delete(handler);
        reject(new Error(`CDP timeout waiting for event ${method}`));
      }, timeoutMs);
      const handler = (params) => {
        clearTimeout(timer);
        this.listeners.get(method)?.delete(handler);
        resolve(params);
      };
      this.on(method, handler);
    });
  }

  close() {
    try { this.ws.close(); } catch (_) {}
  }
}

async function measureBrowserCDP(baseUrl) {
  const exe = findBrowserExecutable();
  if (!exe) {
    return { skipped: true, reason: 'Chrome/Edge executable not found', browser: null };
  }

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bcra-cdp-'));
  let chrome = null;
  let cdp = null;
  let browserVersion = null;

  try {
    chrome = spawn(
      exe,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--remote-debugging-port=0',
        `--user-data-dir=${userDataDir}`,
        'about:blank'
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );

    const cdpPort = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Chrome DevTools port timeout')), 15000);
      let stderrBuf = '';
      chrome.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString();
        const match = stderrBuf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
      chrome.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited prematurely with code ${code}: ${stderrBuf}`));
      });
    });

    const versionResp = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
    const versionJson = await versionResp.json();
    browserVersion = versionJson.Browser || null;

    const listResp = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    const targets = await listResp.json();
    const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error('No CDP page target found');
    }

    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Network.enable');
    await cdp.send('Runtime.enable');

    let phase = 'visit1';
    const reqUrls = new Map();
    const stats = {
      visit1: { localTransferredBytes: 0, totalTransferredBytes: 0, localRequestCount: 0, consoleErrorCount: 0, pageErrorCount: 0 },
      visit2: { localTransferredBytes: 0, totalTransferredBytes: 0, localRequestCount: 0, status304Count: 0 }
    };

    cdp.on('Network.requestWillBeSent', (params) => {
      reqUrls.set(params.requestId, params.request?.url || '');
    });

    cdp.on('Network.responseReceived', (params) => {
      const url = params.response?.url || reqUrls.get(params.requestId) || '';
      if (phase === 'visit2' && url.startsWith(baseUrl) && params.response?.status === 304) {
        stats.visit2.status304Count++;
      }
    });

    cdp.on('Network.loadingFinished', (params) => {
      const url = reqUrls.get(params.requestId) || '';
      const bytes = Number(params.encodedDataLength || 0);
      const bucket = stats[phase];
      if (!bucket) return;
      bucket.totalTransferredBytes += bytes;
      if (url.startsWith(baseUrl)) {
        bucket.localTransferredBytes += bytes;
        bucket.localRequestCount++;
      }
    });

    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (phase === 'visit1' && params.type === 'error') {
        stats.visit1.consoleErrorCount++;
      }
    });

    cdp.on('Runtime.exceptionThrown', () => {
      if (phase === 'visit1') {
        stats.visit1.pageErrorCount++;
      }
    });

    // Visit 1
    const load1 = cdp.waitForEvent('Page.loadEventFired', 25000);
    await cdp.send('Page.navigate', { url: `${baseUrl}/` });
    await load1;
    await new Promise((r) => setTimeout(r, 600));

    const navMetrics = await cdp.send('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const nav = performance.getEntriesByType('navigation')[0] || {};
        const paints = performance.getEntriesByType('paint') || [];
        const fp = paints.find(p => p.name === 'first-paint');
        const fcp = paints.find(p => p.name === 'first-contentful-paint');
        return {
          domContentLoadedMs: nav.domContentLoadedEventEnd || 0,
          loadEventMs: nav.loadEventEnd || 0,
          firstPaintMs: fp ? fp.startTime : 0,
          firstContentfulPaintMs: fcp ? fcp.startTime : 0,
          totalDomNodes: document.querySelectorAll('*').length
        };
      })()`
    });

    const m1 = navMetrics.result?.value || {};

    // Visit 2 (Reload with cache enabled)
    phase = 'visit2';
    const load2 = cdp.waitForEvent('Page.loadEventFired', 25000);
    await cdp.send('Page.reload', { ignoreCache: false });
    await load2;
    await new Promise((r) => setTimeout(r, 500));

    // Tab switching latency across all 7 tabs
    phase = 'tabs';
    const tabSequence = ['indec', 'dolares', 'byma', 'comparador', 'hipotecarios', 'consultas', 'bcra'];
    const tabLatencyEval = await cdp.send('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        const tabs = ${JSON.stringify(tabSequence)};
        const timings = {};
        for (const t of tabs) {
          const btn = document.querySelector('.nav-tab-btn[data-tab="' + t + '"]');
          const t0 = performance.now();
          if (btn) btn.click();
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          timings[t] = Number((performance.now() - t0).toFixed(2));
        }
        return timings;
      })()`
    });

    const tabTimings = tabLatencyEval.result?.value || {};
    const tabVals = Object.values(tabTimings).map(Number);
    const totalTabMs = round2(tabVals.reduce((a, b) => a + b, 0));
    const avgTabMs = tabVals.length ? round2(totalTabMs / tabVals.length) : 0;

    return {
      skipped: false,
      browser: browserVersion,
      initialLoad: {
        domContentLoadedMs: round2(m1.domContentLoadedMs),
        loadEventMs: round2(m1.loadEventMs),
        firstPaintMs: round2(m1.firstPaintMs),
        firstContentfulPaintMs: round2(m1.firstContentfulPaintMs),
        totalDomNodes: Number(m1.totalDomNodes || 0),
        localTransferredBytes: stats.visit1.localTransferredBytes,
        totalTransferredBytes: stats.visit1.totalTransferredBytes,
        localRequestCount: stats.visit1.localRequestCount,
        consoleErrorCount: stats.visit1.consoleErrorCount,
        pageErrorCount: stats.visit1.pageErrorCount
      },
      reload: {
        localTransferredBytes: stats.visit2.localTransferredBytes,
        totalTransferredBytes: stats.visit2.totalTransferredBytes,
        localRequestCount: stats.visit2.localRequestCount,
        status304Count: stats.visit2.status304Count
      },
      tabSwitchLatencyMs: {
        ...tabTimings,
        avgMs: avgTabMs,
        totalMs: totalTabMs
      }
    };
  } finally {
    if (cdp) cdp.close();
    if (chrome && !chrome.killed) {
      try { chrome.kill(); } catch (_) {}
      await new Promise((r) => setTimeout(r, 300));
    }
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch (_) {}
  }
}

function printComparison(baseline, current) {
  const b = baseline.benchmarks || {};
  const c = current.benchmarks || {};
  const rows = [
    ['coldStart.avgMs', b.coldStart?.avgMs, c.coldStart?.avgMs, 'ms'],
    ['concurrentBurst.upstreamCalls', b.concurrentBurst?.upstreamCalls, c.concurrentBurst?.upstreamCalls, 'calls'],
    ['concurrentBurst.totalBurstMs', b.concurrentBurst?.totalBurstMs, c.concurrentBurst?.totalBurstMs, 'ms'],
    ['bymaDegradedFlow.totalFlowMs', b.bymaDegradedFlow?.totalFlowMs, c.bymaDegradedFlow?.totalFlowMs, 'ms'],
    ['bymaDegradedFlow.panel.rawBytes', b.bymaDegradedFlow?.panelPublicBonds?.rawBytes, c.bymaDegradedFlow?.panelPublicBonds?.rawBytes, 'B'],
    ['bymaDegradedFlow.panel.gzipBytes', b.bymaDegradedFlow?.panelPublicBonds?.gzipBytes, c.bymaDegradedFlow?.panelPublicBonds?.gzipBytes, 'B'],
    ['staticRevalidation./app.js.cacheControl', b.staticRevalidation?.['/app.js']?.cacheControl, c.staticRevalidation?.['/app.js']?.cacheControl, ''],
    ['browserCDP.initialLoad.dclMs', b.browserCDP?.initialLoad?.domContentLoadedMs, c.browserCDP?.initialLoad?.domContentLoadedMs, 'ms'],
    ['browserCDP.initialLoad.loadMs', b.browserCDP?.initialLoad?.loadEventMs, c.browserCDP?.initialLoad?.loadEventMs, 'ms'],
    ['browserCDP.reload.localBytes', b.browserCDP?.reload?.localTransferredBytes, c.browserCDP?.reload?.localTransferredBytes, 'B'],
    ['browserCDP.reload.status304Count', b.browserCDP?.reload?.status304Count, c.browserCDP?.reload?.status304Count, 'count'],
    ['browserCDP.tabSwitch.avgMs', b.browserCDP?.tabSwitchLatencyMs?.avgMs, c.browserCDP?.tabSwitchLatencyMs?.avgMs, 'ms'],
    ['browserCDP.tabSwitch.hipotecariosMs', b.browserCDP?.tabSwitchLatencyMs?.hipotecarios, c.browserCDP?.tabSwitchLatencyMs?.hipotecarios, 'ms'],
    ['phaseF.catalog4037.warmP95Ms', b.phaseF?.catalog4037?.warmP95Ms ?? 'N/A', c.phaseF?.catalog4037?.warmP95Ms ?? 'N/A', 'ms'],
    ['phaseF.swrStale.p95Ms', b.phaseF?.swrStaleResponse?.p95Ms ?? 'N/A', c.phaseF?.swrStaleResponse?.p95Ms ?? 'N/A', 'ms'],
    ['phaseF.heavyPayload.warmP95Ms', b.phaseF?.heavyPayloadWarmHit?.warmP95Ms ?? 'N/A', c.phaseF?.heavyPayloadWarmHit?.warmP95Ms ?? 'N/A', 'ms'],
    ['initialEsm.visit1.esmSubmodulesCount', b.initialEsm?.visit1?.esmSubmodulesCount ?? 'N/A', c.initialEsm?.visit1?.esmSubmodulesCount ?? 'N/A', 'files'],
    ['initialEsm.visit1.esmSubmodulesBytes', b.initialEsm?.visit1?.esmSubmodulesBytes ?? 'N/A', c.initialEsm?.visit1?.esmSubmodulesBytes ?? 'N/A', 'B'],
    ['initialEsm.visit1.bcraOverviewReadyMs', b.initialEsm?.visit1?.bcraOverviewReadyMs ?? 'N/A', c.initialEsm?.visit1?.bcraOverviewReadyMs ?? 'N/A', 'ms'],
    ['initialEsm.visit2.status304Count', b.initialEsm?.visit2?.status304Count ?? 'N/A', c.initialEsm?.visit2?.status304Count ?? 'N/A', 'count'],
    ['renderPerf.themeToggleMs', b.renderPerf?.themeToggleMs ?? 'N/A', c.renderPerf?.themeToggleMs ?? 'N/A', 'ms'],
    ['renderPerf.themeToggle.recalcStyleDeltaMs', b.renderPerf?.themeToggle?.recalcStyleDeltaMs ?? 'N/A', c.renderPerf?.themeToggle?.recalcStyleDeltaMs ?? 'N/A', 'ms'],
    ['renderPerf.bcraSelect3000PtsMs', b.renderPerf?.bcraSelect3000PtsMs ?? 'N/A', c.renderPerf?.bcraSelect3000PtsMs ?? 'N/A', 'ms'],
    ['renderPerf.bcraOverviewRangeSwitchMs', b.renderPerf?.bcraOverviewRangeSwitchMs ?? 'N/A', c.renderPerf?.bcraOverviewRangeSwitchMs ?? 'N/A', 'ms'],
    ['renderPerf.comparadorHeavyRenderMs', b.renderPerf?.comparadorHeavyRenderMs ?? 'N/A', c.renderPerf?.comparadorHeavyRenderMs ?? 'N/A', 'ms'],
    ['renderPerf.longTasks.count', b.renderPerf?.longTasks?.count ?? 'N/A', c.renderPerf?.longTasks?.count ?? 'N/A', 'tasks'],
    ['renderPerf.longTasks.totalDurationMs', b.renderPerf?.longTasks?.totalDurationMs ?? 'N/A', c.renderPerf?.longTasks?.totalDurationMs ?? 'N/A', 'ms'],
    ['dataHandlingReal.bcraCatalogConcurrent.upstreamCalls', b.dataHandlingReal?.bcraCatalogConcurrent?.upstreamCalls ?? 'N/A', c.dataHandlingReal?.bcraCatalogConcurrent?.upstreamCalls ?? 'N/A', 'calls'],
    ['dataHandlingReal.bcraCatalogConcurrent.totalMs', b.dataHandlingReal?.bcraCatalogConcurrent?.totalMs ?? 'N/A', c.dataHandlingReal?.bcraCatalogConcurrent?.totalMs ?? 'N/A', 'ms'],
    ['dataHandlingReal.cacheMiss.catalog4037P95Ms', b.dataHandlingReal?.cacheMiss?.catalog4037P95Ms ?? 'N/A', c.dataHandlingReal?.cacheMiss?.catalog4037P95Ms ?? 'N/A', 'ms'],
    ['dataHandlingReal.cacheMiss.heavy1800P95Ms', b.dataHandlingReal?.cacheMiss?.heavy1800P95Ms ?? 'N/A', c.dataHandlingReal?.cacheMiss?.heavy1800P95Ms ?? 'N/A', 'ms'],
    ['dataHandlingReal.frontendReal.bcraIndexFilterMs', b.dataHandlingReal?.frontendReal?.bcraIndexFilterMs ?? 'N/A', c.dataHandlingReal?.frontendReal?.bcraIndexFilterMs ?? 'N/A', 'ms'],
    ['memoryNode.afterCatalog4037.heapUsedMB', b.memoryNode?.afterCatalog4037?.heapUsedMB ?? 'N/A', c.memoryNode?.afterCatalog4037?.heapUsedMB ?? 'N/A', 'MB'],
    ['memoryNode.afterHeavyAndSnapshots.rssMB', b.memoryNode?.afterHeavyAndSnapshots?.rssMB ?? 'N/A', c.memoryNode?.afterHeavyAndSnapshots?.rssMB ?? 'N/A', 'MB'],
    ['memoryNode.afterHeavyAndSnapshots.arrayBuffersMB', b.memoryNode?.afterHeavyAndSnapshots?.arrayBuffersMB ?? 'N/A', c.memoryNode?.afterHeavyAndSnapshots?.arrayBuffersMB ?? 'N/A', 'MB'],
    ['memoryBrowser.initial.jsHeapUsedMB', b.memoryBrowser?.initial?.jsHeapUsedMB ?? 'N/A', c.memoryBrowser?.initial?.jsHeapUsedMB ?? 'N/A', 'MB'],
    ['memoryBrowser.afterAllTabsAndDemo.jsHeapUsedMB', b.memoryBrowser?.afterAllTabsAndDemo?.jsHeapUsedMB ?? 'N/A', c.memoryBrowser?.afterAllTabsAndDemo?.jsHeapUsedMB ?? 'N/A', 'MB'],
    ['memoryBrowser.deltas.jsHeapUsedMB', b.memoryBrowser?.deltas?.jsHeapUsedMB ?? 'N/A', c.memoryBrowser?.deltas?.jsHeapUsedMB ?? 'N/A', 'MB'],
    ['memoryBrowser.deltas.nodes', b.memoryBrowser?.deltas?.nodes ?? 'N/A', c.memoryBrowser?.deltas?.nodes ?? 'N/A', 'nodes'],
    ['memoryBrowser.deltas.jsEventListeners', b.memoryBrowser?.deltas?.jsEventListeners ?? 'N/A', c.memoryBrowser?.deltas?.jsEventListeners ?? 'N/A', 'listeners']
  ];

  console.log('\n=== BENCHMARK COMPARISON (BASELINE vs CURRENT) ===');
  for (const [metric, beforeVal, afterVal, unit] of rows) {
    let deltaStr = '';
    if (typeof beforeVal === 'number' && typeof afterVal === 'number' && beforeVal !== 0) {
      const pct = (((afterVal - beforeVal) / beforeVal) * 100).toFixed(1);
      deltaStr = ` (${Number(pct) > 0 ? '+' : ''}${pct}%)`;
    }
    console.log(`${metric.padEnd(42)} | BEFORE: ${String(beforeVal).padEnd(28)} | AFTER: ${afterVal}${unit ? ' ' + unit : ''}${deltaStr}`);
  }
}

async function measureNodeMemory() {
  const childScript = `
    const http = require('node:http');
    const path = require('node:path');
    const snap = (label) => {
      if (global.gc) global.gc();
      const m = process.memoryUsage();
      return {
        label,
        rssMB: Number((m.rss / 1048576).toFixed(2)),
        heapTotalMB: Number((m.heapTotal / 1048576).toFixed(2)),
        heapUsedMB: Number((m.heapUsed / 1048576).toFixed(2)),
        externalMB: Number((m.external / 1048576).toFixed(2)),
        arrayBuffersMB: Number((m.arrayBuffers / 1048576).toFixed(2))
      };
    };
    (async () => {
      const beforeRequire = snap('before_require');
      const app = require('./server');
      const { cacheService } = require('./services/cacheService');
      const httpClient = require('./services/httpClient');
      const afterRequire = snap('after_require_server');

      const mockCatalog4037 = Array.from({ length: 4037 }, (_, i) => ({
        idVariable: i + 1,
        descripcion: 'Variable Monetaria ' + (i + 1),
        categoria: 'Categoria ' + ((i % 13) + 1),
        tipoSerie: 'Diaria',
        periodicidad: 'D',
        unidadExpresion: 'En millones de pesos',
        moneda: 'ARS',
        primerFechaInformada: '2010-01-01',
        ultFechaInformada: '2026-12-22',
        ultValorInformado: 1000 + i
      }));
      const heavyRows = Array.from({ length: 1800 }, (_, i) => ({
        codigoEntidad: (i % 60) + 1,
        descripcionEntidad: 'Banco Entidad Financiera S.A. ' + (i + 1),
        denominacion: 'Préstamo Personal Línea ' + (i + 1) + ' con tasa fija y destino libre',
        tasaEfectivaAnualMaxima: 65.5,
        costoFinancieroEfectivoTotalMaximo: 88.2,
        plazoMaximoOtorgable: 72,
        montoMaximoOtorgable: 50000000,
        beneficiario: 'Clientes con acreditación de haberes',
        fechaInformacion: '2026-12-20'
      }));
      const origGet = httpClient.get;
      const origReq = httpClient.request;
      httpClient.get = async (url) => {
        if (String(url).includes('/monetarias')) {
          return { status: 200, data: { status: 200, metadata: { resultset: { count: 4037, offset: 0, limit: 5000 } }, results: mockCatalog4037 } };
        }
        throw new Error('Mock skip');
      };
      httpClient.request = async (cfg) => {
        if (String(cfg?.url || '').includes('/Prestamos/Personales')) {
          return { status: 200, data: { status: 200, results: heavyRows } };
        }
        return origReq.call(httpClient, cfg);
      };

      const server = http.createServer(app);
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const baseUrl = 'http://127.0.0.1:' + server.address().port;

      await fetch(baseUrl + '/api/monetarias');
      const afterCatalog4037 = snap('after_catalog4037');
      await fetch(baseUrl + '/api/bcra-transparencia/Prestamos/Personales');
      await fetch(baseUrl + '/api/byma/panel/public-bonds');
      await fetch(baseUrl + '/api/indec/series?ids=145.3_INGNACUAL_DICI_M_38&limit=100');
      const afterHeavyAndSnapshots = snap('after_heavy_and_snapshots');
      const cacheStats = cacheService.getStats({ includeKeys: false });

      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
      httpClient.get = origGet;
      httpClient.request = origReq;
      cacheService.destroy();
      const afterDestroy = snap('after_cache_destroy');
      console.log(JSON.stringify({
        beforeRequire,
        afterRequire,
        afterCatalog4037,
        afterHeavyAndSnapshots,
        afterDestroy,
        cacheStats
      }));
      process.exit(0);
    })().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  `;

  const res = spawnSync(process.execPath, ['--expose-gc', '-e', childScript], {
    cwd: ROOT_DIR,
    env: { ...process.env, NODE_ENV: 'test' },
    encoding: 'utf8',
    timeout: 30000
  });
  if (res.status !== 0) {
    throw new Error(`measureNodeMemory failed: ${res.stderr || res.stdout}`);
  }
  const lines = String(res.stdout || '').trim().split(/\r?\n/).filter(Boolean);
  const jsonLine = [...lines].reverse().find((l) => l.trim().startsWith('{'));
  if (!jsonLine) throw new Error(`measureNodeMemory returned no JSON: ${res.stdout}`);
  return JSON.parse(jsonLine);
}

// ============================================================================
// Phase H: Real Data Handling (bcraCatalogService, cacheMiddleware MISS, ESM real funcs)
// ============================================================================
async function measureDataHandlingReal(baseUrl, cacheService) {
  const bcraCatalogService = require(path.join(ROOT_DIR, 'services', 'bcraCatalogService'));
  const httpClient = require(path.join(ROOT_DIR, 'services', 'httpClient'));
  const origGet = httpClient.get;
  const origRequest = httpClient.request;

  // H1: Concurrent bcraCatalogService calls against mock BCRA v4 endpoint
  let catalogUpstreamCalls = 0;
  const mockCatalog4037 = Array.from({ length: 4037 }, (_, i) => ({
    idVariable: i + 1,
    descripcion: `Variable Monetaria ${i + 1}`,
    categoria: `Categoria ${(i % 13) + 1}`,
    tipoSerie: 'Diaria',
    periodicidad: 'D',
    unidadExpresion: 'En millones de pesos',
    moneda: 'ARS',
    primerFechaInformada: '2010-01-01',
    ultFechaInformada: '2026-12-22',
    ultValorInformado: 1000 + i
  }));

  const mockServer = http.createServer((req, res) => {
    catalogUpstreamCalls++;
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 200,
        metadata: { resultset: { count: 4037, offset: 0, limit: 5000 } },
        results: mockCatalog4037
      }));
    }, 30);
  });
  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const mockBase = `http://127.0.0.1:${mockServer.address().port}`;

  let bcraCatalogConcurrent;
  try {
    cacheService.clear();
    const t0 = performance.now();
    const [fullRes, slimRes] = await Promise.all([
      bcraCatalogService.getFullMonetariasCatalog({ baseUrl: mockBase }),
      bcraCatalogService.getFullMonetariasCatalog({ baseUrl: mockBase, slim: true })
    ]);
    const totalMs = round2(performance.now() - t0);
    bcraCatalogConcurrent = {
      upstreamCalls: catalogUpstreamCalls,
      totalMs,
      fullCount: fullRes?.results?.length || 0,
      slimCount: slimRes?.results?.length || 0
    };
  } finally {
    mockServer.closeAllConnections?.();
    await new Promise((r) => mockServer.close(r));
  }

  // H2: Real cacheMiddleware MISS path (serialization + gzip on 4,037 catalog and 1,800 heavy rows)
  const heavyRows = Array.from({ length: 1800 }, (_, i) => ({
    codigoEntidad: (i % 60) + 1,
    descripcionEntidad: `Banco Entidad Financiera S.A. ${i + 1}`,
    denominacion: `Préstamo Personal Línea ${i + 1} con tasa fija y destino libre`,
    tasaEfectivaAnualMaxima: 65.5,
    costoFinancieroEfectivoTotalMaximo: 88.2,
    plazoMaximoOtorgable: 72,
    montoMaximoOtorgable: 50000000,
    beneficiario: 'Clientes con acreditación de haberes',
    fechaInformacion: '2026-12-20'
  }));

  let cacheMiss;
  try {
    httpClient.get = async (url) => {
      if (String(url).includes('/estadisticas/v4.0/monetarias')) {
        return {
          status: 200,
          data: { status: 200, metadata: { resultset: { count: 4037, offset: 0, limit: 5000 } }, results: mockCatalog4037 }
        };
      }
      return origGet.call(httpClient, url);
    };
    httpClient.request = async (cfg) => {
      if (String(cfg?.url || '').includes('/Prestamos/Personales')) {
        return { status: 200, data: { status: 200, results: heavyRows } };
      }
      return origRequest.call(httpClient, cfg);
    };

    const catMissLat = [];
    const heavyMissLat = [];
    for (let i = 0; i < 5; i++) {
      cacheService.clear();
      const rCat = await httpGetRaw(`${baseUrl}/api/monetarias?bench=${i}`, { 'Accept-Encoding': 'gzip' });
      catMissLat.push(rCat.latencyMs);
      const rHeavy = await httpGetRaw(`${baseUrl}/api/bcra-transparencia/Prestamos/Personales?bench=${i}`, { 'Accept-Encoding': 'gzip' });
      heavyMissLat.push(rHeavy.latencyMs);
    }
    const cStats = summarizeMs(catMissLat);
    const hStats = summarizeMs(heavyMissLat);
    cacheMiss = {
      samples: 5,
      catalog4037AvgMs: cStats.avgMs,
      catalog4037P95Ms: cStats.p95Ms,
      heavy1800AvgMs: hStats.avgMs,
      heavy1800P95Ms: hStats.p95Ms
    };
  } finally {
    httpClient.get = origGet;
    httpClient.request = origRequest;
    cacheService.clear();
  }

  // H3: Real frontend ESM functions imported directly from public/js/modules/
  const loadMod = (rel) => import(pathToFileURL(path.join(ROOT_DIR, 'public', 'js', 'modules', rel)).href);
  const [{ appState }, { tabBcra, buildSparklineSvg, filterOverviewSeries }, { tabIndec }, { tabDolares }, { tabByma, computeLecapMetrics }, { calcCuotaUvas }] = await Promise.all([
    loadMod('state.js'),
    loadMod('tabBcra.js'),
    loadMod('tabIndec.js'),
    loadMod('tabDolares.js'),
    loadMod('tabByma.js'),
    loadMod('tabComparador.js')
  ]);

  const origRenderVars = tabBcra.renderVariablesList;
  tabBcra.renderVariablesList = () => {};
  tabBcra.dom = {};
  appState.bcra.variables = mockCatalog4037;

  const bcraIdxSamples = [];
  for (let i = 0; i < 10; i++) {
    const t0 = performance.now();
    tabBcra._indexCatalog(mockCatalog4037);
    tabBcra.applyCatalogFilters(true);
    bcraIdxSamples.push(performance.now() - t0);
  }
  tabBcra.renderVariablesList = origRenderVars;

  const series1200 = Array.from({ length: 1200 }, (_, i) => {
    const dt = new Date(Date.UTC(2023, 0, 1 + i));
    return [dt.toISOString().slice(0, 10), 1000 + Math.sin(i * 0.05) * 150];
  });
  const sparkSamples = [];
  for (let it = 0; it < 10; it++) {
    const t0 = performance.now();
    for (let c = 0; c < 16; c++) {
      const sliced = filterOverviewSeries(series1200, '2025-01-01', '2026-12-31');
      buildSparklineSvg(sliced, { id: String(c), color: '#0ea5e9', format: 'ars' });
    }
    sparkSamples.push(performance.now() - t0);
  }

  appState.indec.parsedData = Array.from({ length: 1000 }, (_, i) => ({
    date: `${1943 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}-01`,
    '143.3_NO_PR_2004_A_21': 100 + i * 0.1
  }));
  const indecIdxSamples = [];
  for (let it = 0; it < 20; it++) {
    const t0 = performance.now();
    tabIndec.rebuildDateIndexMap();
    indecIdxSamples.push(performance.now() - t0);
  }

  const dates1500 = Array.from({ length: 1500 }, (_, i) => ({
    date: new Date(Date.UTC(2022, 0, 1 + i)).toISOString().slice(0, 10),
    value: 500 + i * 0.5,
    compra: 490 + i * 0.5,
    venta: 510 + i * 0.5
  }));
  appState.dolares.historical.mep = dates1500;
  appState.dolares.historical.oficial = dates1500;
  appState.dolares.historical.blue = dates1500;
  const dolaresIdxSamples = [];
  for (let it = 0; it < 10; it++) {
    const t0 = performance.now();
    tabDolares.rebuildHistoricalIndex();
    dolaresIdxSamples.push(performance.now() - t0);
  }

  const bonds200 = Array.from({ length: 200 }, (_, i) => ({
    symbol: i < 10 ? `S29E${i}` : `BONO${i}`,
    trade: 100 + i * 0.25,
    previousSettlementPrice: 99 + i * 0.25,
    maturityDate: '2027-06-30',
    pagoFinal: 120
  }));
  const bymaSamples = [];
  for (let it = 0; it < 20; it++) {
    const t0 = performance.now();
    tabByma._indexBonds(bonds200);
    for (let j = 0; j < bonds200.length; j++) computeLecapMetrics(bonds200[j], '2026-12-31');
    calcCuotaUvas(100000, 5.5, 240);
    bymaSamples.push(performance.now() - t0);
  }

  return {
    bcraCatalogConcurrent,
    cacheMiss,
    frontendReal: {
      bcraIndexFilterMs: summarizeMs(bcraIdxSamples).avgMs,
      sparkline16x1200Ms: summarizeMs(sparkSamples).avgMs,
      indecDateIndex1000Ms: summarizeMs(indecIdxSamples).avgMs,
      dolaresHistIndex1500Ms: summarizeMs(dolaresIdxSamples).avgMs,
      bymaAndHipoRealMs: summarizeMs(bymaSamples).avgMs
    }
  };
}

// ============================================================================
// Phase I: Deterministic Chrome CDP 4-Axis Benchmark (ESM, Render, LongTasks, Memory)
// ============================================================================
async function measureBrowserAxes(baseUrl, cacheService) {
  const exe = findBrowserExecutable();
  if (!exe) {
    return {
      initialEsm: { skipped: true },
      renderPerf: { skipped: true },
      memoryBrowser: { skipped: true }
    };
  }

  const httpClient = require(path.join(ROOT_DIR, 'services', 'httpClient'));
  const origGet = httpClient.get;
  const origPost = httpClient.post;
  const origRequest = httpClient.request;

  const mockCatalog4037 = Array.from({ length: 4037 }, (_, i) => ({
    idVariable: i + 1,
    descripcion: i === 0 ? 'Reservas Internacionales del BCRA' : `Variable Monetaria ${i + 1}`,
    categoria: `Categoria ${(i % 13) + 1}`,
    tipoSerie: 'Diaria',
    periodicidad: 'D',
    unidadExpresion: 'En millones de pesos',
    moneda: 'ARS',
    primerFechaInformada: '2015-01-01',
    ultFechaInformada: '2026-12-30',
    ultValorInformado: 40000 + i
  }));
  const mockSeries3000 = Array.from({ length: 3000 }, (_, i) => ({
    fecha: new Date(Date.UTC(2018, 0, 1 + i)).toISOString().slice(0, 10),
    valor: 30000 + Math.sin(i * 0.02) * 4000 + i * 3
  }));
  const mockSeries600 = mockSeries3000.slice(-600);
  const mockTarjetas500 = Array.from({ length: 500 }, (_, i) => ({
    codigoEntidad: (i % 35) + 1,
    descripcionEntidad: `Banco ${(i % 35) + 1} S.A.`,
    nombreCompleto: `Tarjeta Crédito Gold ${i + 1}`,
    segmento: 'Clásica / Nacional',
    comisionMaximaAdministracionMantenimiento: 1500 + ((i * 53) % 12000),
    comisionMaximaRenovacion: 8000 + (i % 20) * 500,
    tasaEfectivaAnualMaximaFinanciacion: 62 + (i % 30),
    tasaEfectivaAnualMaximaAdelantoEfectivo: 70 + (i % 25),
    ingresoMinimoMensual: 400000,
    territorioValidez: 'Nacional',
    fechaInformacion: '2026-12-20'
  }));
  const mockIndecData = Array.from({ length: 48 }, (_, i) => [
    `${2023 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}-01`,
    3.2 + (i % 5) * 0.3,
    1200 + i * 40,
    950000 + i * 25000,
    145 + (i % 6),
    146 + (i % 6)
  ]);

  cacheService.clear();
  httpClient.get = async (url) => {
    const u = String(url || '');
    if (u.includes('/estadisticas/v4.0/monetarias')) {
      return { status: 200, data: { status: 200, metadata: { resultset: { count: 4037, offset: 0, limit: 5000 } }, results: mockCatalog4037 } };
    }
    if (u.includes('/estadisticas/v4.0/Monetarias/1')) {
      return { status: 200, data: { status: 200, results: [{ idVariable: 1, detalle: mockSeries3000 }] } };
    }
    if (u.includes('/estadisticas/v4.0/Monetarias/')) {
      return { status: 200, data: { status: 200, results: [{ detalle: mockSeries600 }] } };
    }
    if (u.includes('/estadisticas/v4.0/Metodologia/')) {
      return { status: 200, data: { status: 200, results: [{ id: 1, detalle: 'Metodología de prueba determinística para benchmark.' }] } };
    }
    if (u.includes('/TarjetasCredito')) {
      return { status: 200, data: { status: 200, results: mockTarjetas500 } };
    }
    if (u.includes('datos.gob.ar/series') || u.includes('indec.gob.ar')) {
      return {
        status: 200,
        data: {
          data: mockIndecData,
          meta: [
            { field: { id: 'indice_tiempo' } },
            { field: { id: '145.3_INGNACUAL_DICI_M_38' } },
            { field: { id: '148.3_INUCLEONAL_DICI_M_19' } },
            { field: { id: '158.1_REPTE_0_0_5' } },
            { field: { id: '143.3_NO_PR_2004_A_31' } },
            { field: { id: '143.3_NO_PR_2004_A_21' } }
          ],
          count: mockIndecData.length
        }
      };
    }
    if (u.includes('dolarapi.com/v1/dolares')) {
      return { status: 200, data: [{ casa: 'oficial', compra: 1450, venta: 1500 }, { casa: 'blue', compra: 1510, venta: 1540 }, { casa: 'bolsa', compra: 1490, venta: 1505 }, { casa: 'contadoconliqui', compra: 1510, venta: 1525 }, { casa: 'cripto', compra: 1515, venta: 1530 }] };
    }
    if (u.includes('argentinadatos.com')) {
      if (u.includes('riesgo-pais/ultimo')) return { status: 200, data: { valor: 650, fecha: '2026-12-30' } };
      if (u.includes('riesgo-pais')) return { status: 200, data: [{ fecha: '2026-12-29', valor: 660 }, { fecha: '2026-12-30', valor: 650 }] };
      if (u.includes('dolares')) return { status: 200, data: [{ fecha: '2026-12-29', compra: 1440, venta: 1490 }, { fecha: '2026-12-30', compra: 1450, venta: 1500 }] };
      if (u.includes('plazoFijo')) return { status: 200, data: [{ entidad: 'Banco Nación', tnaClientes: 0.34, tnaNoClientes: 0.34 }] };
      if (u.includes('rendimientos')) return { status: 200, data: [{ entidad: 'mercadopago', rendimientos: [{ moneda: 'ARS', apy: 32.5 }] }] };
      return { status: 200, data: [] };
    }
    throw new Error('Mock skip: ' + u);
  };
  httpClient.post = async () => { throw new Error('Mock post skip'); };
  httpClient.request = async (cfg) => {
    const u = String(cfg?.url || '');
    if (u.includes('/PlazosFijos')) return { status: 200, data: { status: 200, results: [{ codigoEntidad: 11, descripcionEntidad: 'Banco Nación', tasaEfectivaMensual: 2.8, tasaNominalAnual: 34 }] } };
    if (u.includes('/Prestamos/Hipotecarios')) return { status: 200, data: { status: 200, results: [] } };
    return origRequest.call(httpClient, cfg);
  };

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bcra-axes-cdp-'));
  let chrome = null;
  let cdp = null;

  try {
    chrome = spawn(
      exe,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--remote-debugging-port=0',
        `--user-data-dir=${userDataDir}`,
        '--window-size=1440,900',
        'about:blank'
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );

    const cdpPort = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Chrome DevTools port timeout')), 15000);
      let stderrBuf = '';
      chrome.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString();
        const match = stderrBuf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
      chrome.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited prematurely with code ${code}: ${stderrBuf}`));
      });
    });

    const listResp = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    const targets = await listResp.json();
    const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
    if (!pageTarget?.webSocketDebuggerUrl) throw new Error('No CDP page target found');

    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Network.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Performance.enable');

    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        window.__benchLongTasks = [];
        if (typeof PerformanceObserver !== 'undefined') {
          try {
            const po = new PerformanceObserver((list) => {
              for (const entry of list.getEntries()) {
                window.__benchLongTasks.push({ name: entry.name, duration: entry.duration, startTime: entry.startTime });
              }
            });
            po.observe({ entryTypes: ['longtask'] });
          } catch (_) {}
        }
      })();`
    });

    let phase = 'visit1';
    const reqMeta = new Map();
    const netRecords = { visit1: [], visit2: [] };

    cdp.on('Network.requestWillBeSent', (p) => {
      reqMeta.set(p.requestId, { url: p.request?.url || '', status: 0, fromDiskCache: false, bytes: 0 });
    });
    cdp.on('Network.responseReceived', (p) => {
      const rec = reqMeta.get(p.requestId) || { url: p.response?.url || '', bytes: 0 };
      rec.url = p.response?.url || rec.url;
      rec.status = Number(p.response?.status || 0);
      rec.fromDiskCache = Boolean(p.response?.fromDiskCache);
      reqMeta.set(p.requestId, rec);
    });
    cdp.on('Network.loadingFinished', (p) => {
      const rec = reqMeta.get(p.requestId);
      if (!rec) return;
      rec.bytes = Number(p.encodedDataLength || 0);
      if (netRecords[phase]) netRecords[phase].push(rec);
    });

    const summarizeLocalNet = (arr) => {
      const local = arr.filter((r) => String(r.url || '').startsWith(baseUrl));
      const esmSub = local.filter((r) => r.url.includes('/js/modules/'));
      const allEsm = local.filter((r) => r.url.includes('/js/modules/') || r.url.endsWith('/app.js'));
      const apis = local.filter((r) => r.url.includes('/api/'));
      const statics = local.filter((r) => !r.url.includes('/api/'));
      return {
        localRequestCount: local.length,
        totalLocalBytes: local.reduce((a, b) => a + b.bytes, 0),
        staticCount: statics.length,
        staticBytes: statics.reduce((a, b) => a + b.bytes, 0),
        esmSubmodulesCount: esmSub.length,
        esmSubmodulesBytes: esmSub.reduce((a, b) => a + b.bytes, 0),
        allEsmCount: allEsm.length,
        allEsmBytes: allEsm.reduce((a, b) => a + b.bytes, 0),
        apiCount: apis.length,
        apiBytes: apis.reduce((a, b) => a + b.bytes, 0),
        status304Count: local.filter((r) => r.status === 304).length,
        diskCacheCount: local.filter((r) => r.fromDiskCache).length
      };
    };

    const getPerfMap = async () => {
      const { metrics } = await cdp.send('Performance.getMetrics');
      const map = {};
      for (const m of metrics || []) map[m.name] = m.value;
      return map;
    };

    const evalPage = async (expression) => {
      const res = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      return res.result?.value;
    };

    // Visit 1: Navigate & measure time to real BCRA interactivity (catalog + 16 overview cards)
    const load1 = cdp.waitForEvent('Page.loadEventFired', 25000);
    await cdp.send('Page.navigate', { url: `${baseUrl}/` });
    await load1;

    const ready1 = await evalPage(`(async () => {
      const deadline = performance.now() + 15000;
      let catalogMs = null;
      let overviewMs = null;
      while (performance.now() < deadline) {
        if (catalogMs === null && document.querySelectorAll('#variablesList li[data-id]').length > 0) {
          catalogMs = Number(performance.now().toFixed(2));
        }
        if (overviewMs === null && document.querySelectorAll('#bcraOverviewGrid .overview-card[data-id]').length === 16) {
          overviewMs = Number(performance.now().toFixed(2));
        }
        if (catalogMs !== null && overviewMs !== null) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      return { catalogReadyMs: catalogMs, overviewReadyMs: overviewMs };
    })()`);
    await new Promise((r) => setTimeout(r, 200));

    const v1Summary = {
      ...summarizeLocalNet(netRecords.visit1),
      bcraCatalogReadyMs: ready1?.catalogReadyMs ?? null,
      bcraOverviewReadyMs: ready1?.overviewReadyMs ?? null
    };

    // Capture initial browser memory & DOM metrics before reload/tab tour
    const heapInit = await cdp.send('Runtime.getHeapUsage');
    const perfInit = await getPerfMap();

    // Visit 2: Reload with cache enabled
    phase = 'visit2';
    const load2 = cdp.waitForEvent('Page.loadEventFired', 25000);
    await cdp.send('Page.reload', { ignoreCache: false });
    await load2;
    await evalPage(`(async () => {
      const deadline = performance.now() + 15000;
      while (performance.now() < deadline) {
        if (document.querySelectorAll('#bcraOverviewGrid .overview-card[data-id]').length === 16) break;
        await new Promise((r) => setTimeout(r, 25));
      }
    })()`);
    await new Promise((r) => setTimeout(r, 150));
    const v2Summary = summarizeLocalNet(netRecords.visit2);

    // Axis 2: Runtime rendering measurements (reset longtasks baseline cleanly after load)
    phase = 'render';
    await evalPage(`(() => { window.__benchLongTasks = []; })()`);

    // 2.1 Theme toggle Oscuro -> Claro + Perf metrics delta
    const perfBeforeTheme = await getPerfMap();
    const themeToggleMs = await evalPage(`(async () => {
      const t0 = performance.now();
      document.getElementById('themeToggleBtn')?.click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return Number((performance.now() - t0).toFixed(2));
    })()`);
    const perfAfterTheme = await getPerfMap();
    await evalPage(`(async () => {
      document.getElementById('themeToggleBtn')?.click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    })()`);

    // 2.2 Select BCRA variable 1 (3,000 pts) -> Chart.js + table switch + return to overview
    const bcraSelect3000PtsMs = await evalPage(`(async () => {
      const t0 = performance.now();
      const li = document.querySelector('#variablesList li[data-id="1"]') || document.querySelector('#variablesList li[data-id]');
      if (li) li.click();
      const deadline = performance.now() + 15000;
      while (performance.now() < deadline) {
        const dashVisible = !document.getElementById('dashboardContent')?.classList.contains('hidden');
        const chartOk = typeof Chart !== 'undefined' && (Chart.getChart('monetaryChart')?.data?.datasets?.[0]?.data?.length || 0) >= 1000;
        if (dashVisible && chartOk) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return Number((performance.now() - t0).toFixed(2));
    })()`);

    const bcraTableSwitchMs = await evalPage(`(async () => {
      const t0 = performance.now();
      document.getElementById('btnTabTable')?.click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return Number((performance.now() - t0).toFixed(2));
    })()`);

    await evalPage(`(async () => {
      document.getElementById('btnBackToBcraOverview')?.click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    })()`);

    // 2.3 Overview 16 sparklines range switch (3M -> Todo -> 1M)
    const perfBeforeRange = await getPerfMap();
    const bcraOverviewRangeSwitchMs = await evalPage(`(async () => {
      const t0 = performance.now();
      document.querySelector('#overviewQuickRanges button[data-overview-range="all"]')?.click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      document.querySelector('#overviewQuickRanges button[data-overview-range="30"]')?.click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return Number((performance.now() - t0).toFixed(2));
    })()`);
    const perfAfterRange = await getPerfMap();

    // 2.4 Comparador Tarjetas (500 mocked rows): load, sort column & filter
    const comparadorHeavyRenderMs = await evalPage(`(async () => {
      document.querySelector('.nav-tab-btn[data-tab="comparador"]')?.click();
      const deadline1 = performance.now() + 10000;
      while (performance.now() < deadline1) {
        if (document.getElementById('btnShowTarjetas')) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      document.getElementById('btnShowTarjetas')?.click();
      const deadline2 = performance.now() + 10000;
      while (performance.now() < deadline2) {
        if (document.querySelectorAll('#tarjetasTableBody tr').length > 10) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const t0 = performance.now();
      document.querySelector('#tarjetasTable th[data-sort-key="comisionMantenimiento"]')?.click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const input = document.getElementById('bankSearchInput');
      if (input) {
        input.value = 'Banco 1';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      await new Promise((r) => setTimeout(r, 220));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const elapsed = Number((performance.now() - t0).toFixed(2));
      if (input) {
        input.value = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      return elapsed;
    })()`);

    // Axis 4 post: Visit remaining tabs + Demo Deudor + cycle BCRA variable 2x
    await evalPage(`(async () => {
      for (const t of ['indec', 'dolares', 'byma', 'hipotecarios', 'consultas']) {
        document.querySelector('.nav-tab-btn[data-tab="' + t + '"]')?.click();
        await new Promise((r) => setTimeout(r, 250));
      }
      document.getElementById('btnEjemploDemoCuit')?.click();
      await new Promise((r) => setTimeout(r, 150));
      document.getElementById('btnToggleHistoricoTable')?.click();
      await new Promise((r) => setTimeout(r, 150));
      document.querySelector('.nav-tab-btn[data-tab="bcra"]')?.click();
      await new Promise((r) => setTimeout(r, 150));
      for (const id of ['1', '4', '1']) {
        const li = document.querySelector('#variablesList li[data-id="' + id + '"]');
        if (li) li.click();
        await new Promise((r) => setTimeout(r, 150));
      }
    })()`);

    const longTasksRaw = await evalPage(`(() => window.__benchLongTasks || [])()`) || [];
    const heapAfter = await cdp.send('Runtime.getHeapUsage');
    const perfAfter = await getPerfMap();

    const longTasksTotalMs = round2(longTasksRaw.reduce((a, b) => a + Number(b.duration || 0), 0));
    const longTasksMaxMs = round2(longTasksRaw.reduce((a, b) => Math.max(a, Number(b.duration || 0)), 0));

    const initHeapMB = round2((heapInit.usedSize || 0) / 1048576);
    const afterHeapMB = round2((heapAfter.usedSize || 0) / 1048576);

    return {
      initialEsm: {
        skipped: false,
        visit1: v1Summary,
        visit2: v2Summary
      },
      renderPerf: {
        skipped: false,
        themeToggleMs: round2(themeToggleMs),
        themeToggle: {
          recalcStyleDeltaMs: round2(((perfAfterTheme.RecalcStyleDuration || 0) - (perfBeforeTheme.RecalcStyleDuration || 0)) * 1000),
          layoutDeltaMs: round2(((perfAfterTheme.LayoutDuration || 0) - (perfBeforeTheme.LayoutDuration || 0)) * 1000),
          recalcStyleDeltaCount: Math.round((perfAfterTheme.RecalcStyleCount || 0) - (perfBeforeTheme.RecalcStyleCount || 0)),
          layoutDeltaCount: Math.round((perfAfterTheme.LayoutCount || 0) - (perfBeforeTheme.LayoutCount || 0))
        },
        bcraSelect3000PtsMs: round2(bcraSelect3000PtsMs),
        bcraTableSwitchMs: round2(bcraTableSwitchMs),
        bcraOverviewRangeSwitchMs: round2(bcraOverviewRangeSwitchMs),
        overviewRangeDelta: {
          recalcStyleDeltaMs: round2(((perfAfterRange.RecalcStyleDuration || 0) - (perfBeforeRange.RecalcStyleDuration || 0)) * 1000),
          layoutDeltaMs: round2(((perfAfterRange.LayoutDuration || 0) - (perfBeforeRange.LayoutDuration || 0)) * 1000)
        },
        comparadorHeavyRenderMs: round2(comparadorHeavyRenderMs),
        longTasks: {
          count: longTasksRaw.length,
          totalDurationMs: longTasksTotalMs,
          maxDurationMs: longTasksMaxMs
        }
      },
      memoryBrowser: {
        skipped: false,
        initial: {
          jsHeapUsedMB: initHeapMB,
          jsHeapTotalMB: round2((heapInit.totalSize || 0) / 1048576),
          nodes: Math.round(perfInit.Nodes || 0),
          documents: Math.round(perfInit.Documents || 0),
          jsEventListeners: Math.round(perfInit.JSEventListeners || 0)
        },
        afterAllTabsAndDemo: {
          jsHeapUsedMB: afterHeapMB,
          jsHeapTotalMB: round2((heapAfter.totalSize || 0) / 1048576),
          nodes: Math.round(perfAfter.Nodes || 0),
          documents: Math.round(perfAfter.Documents || 0),
          jsEventListeners: Math.round(perfAfter.JSEventListeners || 0)
        },
        deltas: {
          jsHeapUsedMB: round2(afterHeapMB - initHeapMB),
          nodes: Math.round((perfAfter.Nodes || 0) - (perfInit.Nodes || 0)),
          jsEventListeners: Math.round((perfAfter.JSEventListeners || 0) - (perfInit.JSEventListeners || 0))
        }
      }
    };
  } finally {
    httpClient.get = origGet;
    httpClient.post = origPost;
    httpClient.request = origRequest;
    cacheService.clear();
    if (cdp) cdp.close();
    if (chrome && !chrome.killed) {
      try { chrome.kill(); } catch (_) {}
      await new Promise((r) => setTimeout(r, 300));
    }
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch (_) {}
  }
}

// ============================================================================
// Phase F: Catalog 4,037, SWR Stale Response, Heavy Payload Warm HIT & Comparador Filter
// ============================================================================
async function measurePhaseF(baseUrl, cacheService) {
  const httpClient = require(path.join(ROOT_DIR, 'services', 'httpClient'));
  const origGet = httpClient.get;
  const origRequest = httpClient.request;

  try {
    // F1: 4,037-variable catalog cold + warm HIT
    cacheService.clear();
    const mockCatalog4037 = Array.from({ length: 4037 }, (_, i) => ({
      idVariable: i + 1,
      descripcion: `Variable Monetaria ${i + 1}`,
      categoria: `Categoria ${(i % 13) + 1}`,
      tipoSerie: 'Diaria',
      periodicidad: 'D',
      unidadExpresion: 'En millones de pesos',
      moneda: 'ARS',
      primerFechaInformada: '2010-01-01',
      ultFechaInformada: '2026-12-22',
      ultValorInformado: 1000 + i
    }));

    httpClient.get = async (url) => {
      if (String(url).includes('/estadisticas/v4.0/monetarias')) {
        return {
          status: 200,
          data: {
            status: 200,
            metadata: { resultset: { count: 4037, offset: 0, limit: 5000 } },
            results: mockCatalog4037
          }
        };
      }
      if (String(url).includes('dolarapi.com/v1/dolares')) {
        await new Promise((r) => setTimeout(r, 150));
        return { status: 200, data: [{ casa: 'oficial', compra: 1500, venta: 1550 }] };
      }
      throw new Error('Mock skip');
    };

    const catCold = await httpGetRaw(`${baseUrl}/api/monetarias`, { 'Accept-Encoding': 'gzip' });
    const catWarmLatencies = [];
    for (let i = 0; i < 10; i++) {
      const r = await httpGetRaw(`${baseUrl}/api/monetarias`, { 'Accept-Encoding': 'gzip' });
      catWarmLatencies.push(r.latencyMs);
    }
    const catStats = summarizeMs(catWarmLatencies);

    // F2: SWR Stale Response latency
    const liveWarm = await httpGetRaw(`${baseUrl}/api/mercado/cotizaciones-live`, { 'Accept-Encoding': 'gzip' });
    const swrLatencies = [];
    const liveKey = 'GET:/api/mercado/cotizaciones-live';
    for (let i = 0; i < 5; i++) {
      const entry = cacheService.store.get(liveKey);
      if (entry) entry.expiresAt = Date.now() - 1000;
      const rStale = await httpGetRaw(`${baseUrl}/api/mercado/cotizaciones-live`, { 'Accept-Encoding': 'gzip' });
      swrLatencies.push(rStale.latencyMs);
      await new Promise((r) => setTimeout(r, 180));
    }
    const swrStats = summarizeMs(swrLatencies);

    // F3: Heavy payload (~1.5MB Prestamos/Personales) warm HIT p95
    const heavyRows = Array.from({ length: 1800 }, (_, i) => ({
      codigoEntidad: (i % 60) + 1,
      descripcionEntidad: `Banco Entidad Financiera S.A. ${i + 1}`,
      denominacion: `Préstamo Personal Línea ${i + 1} con tasa fija y destino libre`,
      tasaEfectivaAnualMaxima: 65.5,
      costoFinancieroEfectivoTotalMaximo: 88.2,
      plazoMaximoOtorgable: 72,
      montoMaximoOtorgable: 50000000,
      beneficiario: 'Clientes con acreditación de haberes',
      fechaInformacion: '2026-12-20'
    }));
    httpClient.request = async (config) => {
      if (String(config?.url || '').includes('/Prestamos/Personales')) {
        return { status: 200, data: { status: 200, results: heavyRows } };
      }
      return origRequest.call(httpClient, config);
    };

    const heavyCold = await httpGetRaw(`${baseUrl}/api/bcra-transparencia/Prestamos/Personales`, { 'Accept-Encoding': 'gzip' });
    const heavyWarmLatencies = [];
    for (let i = 0; i < 10; i++) {
      const r = await httpGetRaw(`${baseUrl}/api/bcra-transparencia/Prestamos/Personales`, { 'Accept-Encoding': 'gzip' });
      heavyWarmLatencies.push(r.latencyMs);
    }
    const heavyStats = summarizeMs(heavyWarmLatencies);

    // F4: Comparador table-filter + Intl.NumberFormat microbenchmark (500 rows)
    const rows500 = Array.from({ length: 500 }, (_, i) => ({
      entidad: `Banco ${i % 40}`,
      nombre: `Tarjeta Gold ${i}`,
      comisionMantenimiento: 1000 + (i * 37) % 15000,
      teaFinanciacion: 60 + (i % 35)
    }));
    const cachedFmt = new Intl.NumberFormat('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const uncachedSamples = [];
    const cachedSamples = [];
    for (let it = 0; it < 20; it++) {
      const t0 = performance.now();
      rows500
        .filter((r) => r.entidad.includes('1'))
        .sort((a, b) => a.comisionMantenimiento - b.comisionMantenimiento)
        .map((r) => new Intl.NumberFormat('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(r.comisionMantenimiento));
      uncachedSamples.push(performance.now() - t0);

      const t1 = performance.now();
      rows500
        .filter((r) => r.entidad.includes('1'))
        .sort((a, b) => a.comisionMantenimiento - b.comisionMantenimiento)
        .map((r) => cachedFmt.format(r.comisionMantenimiento));
      cachedSamples.push(performance.now() - t1);
    }
    const uncachedStats = summarizeMs(uncachedSamples);
    const cachedStats = summarizeMs(cachedSamples);

    return {
      catalog4037: {
        status: catCold.status,
        coldMs: catCold.latencyMs,
        rawBytes: catCold.rawBytes,
        gzipBytes: catCold.wireBytes,
        warmAvgMs: catStats.avgMs,
        warmP50Ms: catStats.p50Ms,
        warmP95Ms: catStats.p95Ms
      },
      swrStaleResponse: {
        initialStatus: liveWarm.status,
        samples: swrLatencies.length,
        avgMs: swrStats.avgMs,
        p50Ms: swrStats.p50Ms,
        p95Ms: swrStats.p95Ms
      },
      heavyPayloadWarmHit: {
        status: heavyCold.status,
        coldMs: heavyCold.latencyMs,
        rawBytes: heavyCold.rawBytes,
        gzipBytes: heavyCold.wireBytes,
        warmAvgMs: heavyStats.avgMs,
        warmP50Ms: heavyStats.p50Ms,
        warmP95Ms: heavyStats.p95Ms
      },
      comparadorFilterMicrobench: {
        rows: 500,
        iterations: 20,
        uncachedIntlAvgMs: uncachedStats.avgMs,
        cachedIntlAvgMs: cachedStats.avgMs,
        cachedIntlP95Ms: cachedStats.p95Ms
      }
    };
  } finally {
    httpClient.get = origGet;
    httpClient.request = origRequest;
    cacheService.clear();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  console.log('[Benchmark] Phase A: Measuring cold start (5 fresh processes)...');
  const coldStart = measureColdStart(5);

  console.log('[Benchmark] Phase B: Measuring concurrent burst (10 parallel GETs)...');
  const concurrentBurst = await measureConcurrentBurst(10, 120);

  // Boot ephemeral server for Phases C, D, E2, F
  const app = require(path.join(ROOT_DIR, 'server'));
  const { cacheService } = require(path.join(ROOT_DIR, 'services', 'cacheService'));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  let bymaDegradedFlow;
  let staticRevalidation;
  let frontendMicrobenchmarks;
  let browserCDP;
  let phaseF;
  let memoryNode;
  let dataHandlingReal;
  let browserAxes;

  try {
    console.log('[Benchmark] Phase C: Measuring BYMA degraded flow...');
    bymaDegradedFlow = await measureBymaDegradedFlow(baseUrl, cacheService);

    console.log('[Benchmark] Phase D: Measuring static asset caching & revalidation...');
    staticRevalidation = await measureStaticRevalidation(baseUrl);

    console.log('[Benchmark] Phase E1: Running frontend algorithmic microbenchmarks...');
    frontendMicrobenchmarks = measureFrontendMicrobenchmarks();

    console.log('[Benchmark] Phase E2: Running Chrome Headless CDP measurements...');
    browserCDP = await measureBrowserCDP(baseUrl);

    console.log('[Benchmark] Phase F: Measuring 4,037 catalog, SWR, heavy payload HIT & comparador filter...');
    phaseF = await measurePhaseF(baseUrl, cacheService);

    console.log('[Benchmark] Phase G: Measuring Node.js server memory snapshots (--expose-gc)...');
    memoryNode = await measureNodeMemory();

    console.log('[Benchmark] Phase H: Measuring real data-handling paths (bcraCatalogService, cache MISS, ESM modules)...');
    dataHandlingReal = await measureDataHandlingReal(baseUrl, cacheService);

    console.log('[Benchmark] Phase I: Measuring deterministic Chrome CDP 4-axis suite (ESM, render, longTasks, heap)...');
    browserAxes = await measureBrowserAxes(baseUrl, cacheService);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    cacheService.destroy();
  }

  const output = {
    schemaVersion: '1.1.0',
    capturedAt: new Date().toISOString(),
    phase: args.compare ? 'post_change' : 'baseline',
    environment: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      browser: browserCDP?.browser || null
    },
    benchmarks: {
      coldStart,
      concurrentBurst,
      bymaDegradedFlow,
      staticRevalidation,
      frontendMicrobenchmarks,
      browserCDP,
      phaseF,
      initialEsm: browserAxes.initialEsm,
      renderPerf: browserAxes.renderPerf,
      dataHandlingReal,
      memoryNode,
      memoryBrowser: browserAxes.memoryBrowser
    }
  };

  if (args.out) {
    fs.mkdirSync(path.dirname(args.out), { recursive: true });
    fs.writeFileSync(args.out, JSON.stringify(output, null, 2), 'utf8');
    console.log(`[Benchmark] Written metrics to ${args.out}`);
  } else {
    console.log(JSON.stringify(output, null, 2));
  }

  if (args.compare) {
    const baseline = JSON.parse(fs.readFileSync(args.compare, 'utf8'));
    printComparison(baseline, output);
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[Benchmark] Fatal error:', err);
    process.exit(1);
  });
