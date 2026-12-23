#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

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
    ['phaseF.heavyPayload.warmP95Ms', b.phaseF?.heavyPayloadWarmHit?.warmP95Ms ?? 'N/A', c.phaseF?.heavyPayloadWarmHit?.warmP95Ms ?? 'N/A', 'ms']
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
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    cacheService.destroy();
  }

  const output = {
    schemaVersion: '1.0.0',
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
      phaseF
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
