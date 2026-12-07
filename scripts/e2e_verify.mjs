/**
 * e2e_verify.mjs
 * Real-browser opaque-box E2E verification runner using Node 22 native WebSocket + fetch + Chrome Headless CDP.
 * Usage:
 *   node scripts/e2e_verify.mjs --tier=all
 *   node scripts/e2e_verify.mjs --tier=1|2|3|4 --area=E1..E7 --json report.json
 *   node scripts/e2e_verify.mjs --smoke
 */

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

import { CDPClient, sleep } from './e2e_suite/cdp_client.mjs';
import { TIER1_CASES } from './e2e_suite/cases_tier1.mjs';
import { TIER2_CASES } from './e2e_suite/cases_tier2.mjs';
import { TIER3_CASES, TIER4_CASES } from './e2e_suite/cases_tier3_4.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_DIR = path.resolve(__dirname, '..');
const DEFAULT_CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

function parseCliArgs(argv) {
  const opts = {
    tier: 'all',
    area: null,
    smoke: false,
    jsonPath: null
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--smoke') {
      opts.smoke = true;
    } else if (arg.startsWith('--tier=')) {
      opts.tier = arg.split('=')[1].toLowerCase();
    } else if (arg === '--tier' && argv[i + 1]) {
      opts.tier = argv[++i].toLowerCase();
    } else if (arg.startsWith('--area=')) {
      opts.area = arg.split('=')[1].toUpperCase();
    } else if (arg === '--area' && argv[i + 1]) {
      opts.area = argv[++i].toUpperCase();
    } else if (arg.startsWith('--json=')) {
      opts.jsonPath = arg.split('=')[1];
    } else if (arg === '--json' && argv[i + 1]) {
      opts.jsonPath = argv[++i];
    }
  }

  if (!['all', '1', '2', '3', '4'].includes(opts.tier)) {
    throw new Error(`Invalid --tier value "${opts.tier}". Expected all|1|2|3|4.`);
  }
  if (opts.area && !/^E[1-7]$/.test(opts.area)) {
    throw new Error(`Invalid --area value "${opts.area}". Expected E1..E7.`);
  }
  return opts;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(baseUrl, serverProc, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (serverProc.exitCode !== null) {
      throw new Error(`server.js exited prematurely with code ${serverProc.exitCode}`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.status === 200) {
        const body = await res.json();
        if (body && body.status === 'ok') {
          return body;
        }
      }
    } catch {}
    await sleep(200);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${baseUrl}/api/health`);
}

function launchChromeAndGetWs(chromePath, userDataDir, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--window-size=1440,900',
      'about:blank'
    ];

    const proc = spawn(chromePath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderrBuf = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        proc.removeListener('exit', onExit);
        forceKillProcessTree(proc);
        reject(new Error(`Timed out waiting for Chrome DevTools WS URL. stderr=${stderrBuf}`));
      }
    }, timeoutMs);

    const onExit = (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Chrome exited prematurely (code=${code}). stderr=${stderrBuf}`));
      }
    };
    proc.once('exit', onExit);

    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        proc.removeListener('exit', onExit);
        resolve({ proc, browserWsUrl: match[1] });
      }
    });
  });
}

async function resolvePageWsUrl(browserWsUrl) {
  const parsed = new URL(browserWsUrl);
  const httpBase = `http://${parsed.host}`;
  const start = Date.now();
  while (Date.now() - start < 10000) {
    try {
      const res = await fetch(`${httpBase}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch {}
    await sleep(150);
  }
  throw new Error(`Could not resolve Chrome page WebSocket URL from ${httpBase}/json/list`);
}

function forceKillProcessTree(proc) {
  if (!proc || proc.pid === undefined || proc.exitCode !== null) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {}
  } else {
    try {
      proc.kill('SIGTERM');
    } catch {}
    try {
      proc.kill('SIGKILL');
    } catch {}
  }
}

function selectCases(opts) {
  if (opts.smoke) {
    const smokeIds = new Set(['E1-T1-01', 'E2-T1-01', 'E7-T1-01']);
    return TIER1_CASES.filter((c) => smokeIds.has(c.id));
  }

  let selected = [];
  if (opts.tier === 'all' || opts.tier === '1') selected.push(...TIER1_CASES);
  if (opts.tier === 'all' || opts.tier === '2') selected.push(...TIER2_CASES);
  if (opts.tier === 'all' || opts.tier === '3') selected.push(...TIER3_CASES);
  if (opts.tier === 'all' || opts.tier === '4') selected.push(...TIER4_CASES);

  if (opts.area) {
    selected = selected.filter((c) => c.area === opts.area);
  }
  return selected;
}

async function runWithTimeout(fn, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      fn(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Test case timed out after ${timeoutMs}ms`)), timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const cases = selectCases(opts);
  if (cases.length === 0) {
    throw new Error('No test cases matched the selected filters.');
  }

  const chromePath = process.env.CHROME_PATH || DEFAULT_CHROME_PATH;
  if (!fs.existsSync(chromePath)) {
    throw new Error(`Chrome executable not found at "${chromePath}". Set CHROME_PATH env var.`);
  }

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bcra-e2e-'));
  const userDataDir = path.join(tempRoot, 'chrome-profile');
  const downloadDir = path.join(tempRoot, 'downloads');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(downloadDir, { recursive: true });

  let serverProc = null;
  let chromeProc = null;
  let cdp = null;
  let shuttingDown = false;

  const cleanup = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (cdp) {
      try {
        await cdp.clearFetchInterceptor().catch(() => {});
        cdp.close();
      } catch {}
    }
    forceKillProcessTree(chromeProc);
    forceKillProcessTree(serverProc);
    await sleep(250);
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {}
  };

  const onSignal = async (sig) => {
    console.error(`\n[E2E] Received ${sig}, cleaning up processes and temp directories...`);
    await cleanup();
    process.exit(130);
  };
  process.once('SIGINT', () => onSignal('SIGINT'));
  process.once('SIGTERM', () => onSignal('SIGTERM'));

  const results = [];
  const runStart = Date.now();

  try {
    let serverStderr = '';
    serverProc = spawn('node', ['server.js'], {
      cwd: PROJECT_DIR,
      env: { ...process.env, PORT: String(port) },
      stdio: ['ignore', 'ignore', 'pipe']
    });
    serverProc.stderr.on('data', (d) => {
      serverStderr += d.toString('utf8');
    });

    const health = await waitForHealth(baseUrl, serverProc, 15000).catch((err) => {
      throw new Error(`${err.message}\nServer stderr:\n${serverStderr}`);
    });
    console.log(`[E2E] Server ready at ${baseUrl} (health=${health.status})`);

    const launched = await launchChromeAndGetWs(chromePath, userDataDir, 15000);
    chromeProc = launched.proc;
    const pageWsUrl = await resolvePageWsUrl(launched.browserWsUrl);

    cdp = new CDPClient(pageWsUrl);
    await cdp.connect();
    await cdp.init(downloadDir);

    console.log(`[E2E] Chrome CDP attached. Running ${cases.length} case(s) (tier=${opts.smoke ? 'smoke' : opts.tier}${opts.area ? `, area=${opts.area}` : ''})...\n`);

    const ctx = { baseUrl, downloadDir, projectDir: PROJECT_DIR };

    for (let i = 0; i < cases.length; i++) {
      const tc = cases[i];
      const t0 = Date.now();
      let passed = false;
      let errorMsg = null;

      try {
        await runWithTimeout(() => tc.run(cdp, ctx), 45000);
        passed = true;
      } catch (err) {
        passed = false;
        errorMsg = err?.message || String(err);
      } finally {
        await cdp.clearFetchInterceptor().catch(() => {});
      }

      const durationMs = Date.now() - t0;
      results.push({
        id: tc.id,
        tier: tc.tier,
        area: tc.area,
        title: tc.title,
        status: passed ? 'PASS' : 'FAIL',
        durationMs,
        error: errorMsg
      });

      const prefix = `[${String(i + 1).padStart(2, '0')}/${String(cases.length).padStart(2, '0')}]`;
      if (passed) {
        console.log(`${prefix} PASS ${tc.id} (${durationMs}ms) - ${tc.title}`);
      } else {
        console.log(`${prefix} FAIL ${tc.id} (${durationMs}ms) - ${tc.title}\n     -> ${errorMsg}`);
      }
    }
  } finally {
    await cleanup();
  }

  const totalMs = Date.now() - runStart;
  const passedCount = results.filter((r) => r.status === 'PASS').length;
  const failedResults = results.filter((r) => r.status === 'FAIL');

  const tierSummary = {};
  for (const r of results) {
    const key = `Tier ${r.tier}`;
    if (!tierSummary[key]) tierSummary[key] = { total: 0, passed: 0, failed: 0 };
    tierSummary[key].total++;
    if (r.status === 'PASS') tierSummary[key].passed++;
    else tierSummary[key].failed++;
  }

  console.log('\n==================== E2E SUMMARY ====================');
  for (const [tierLabel, s] of Object.entries(tierSummary)) {
    console.log(`${tierLabel}: ${s.passed}/${s.total} passed (${s.failed} failed)`);
  }
  console.log(`Total: ${passedCount}/${results.length} passed (${failedResults.length} failed) in ${(totalMs / 1000).toFixed(2)}s`);

  if (failedResults.length > 0) {
    console.log('\n--- Failures ---');
    for (const f of failedResults) {
      console.log(`* ${f.id} [${f.area}/T${f.tier}]: ${f.error}`);
    }
  }

  if (opts.jsonPath) {
    const outPath = path.isAbsolute(opts.jsonPath) ? opts.jsonPath : path.resolve(PROJECT_DIR, opts.jsonPath);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(
      outPath,
      JSON.stringify(
        {
          timestamp: new Date().toISOString(),
          mode: opts.smoke ? 'smoke' : `tier=${opts.tier}`,
          area: opts.area,
          total: results.length,
          passed: passedCount,
          failed: failedResults.length,
          durationMs: totalMs,
          tierSummary,
          results
        },
        null,
        2
      ),
      'utf8'
    );
    console.log(`\n[E2E] JSON report written to ${outPath}`);
  }

  process.exit(failedResults.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('[E2E Fatal Error]', err);
  process.exit(1);
});
