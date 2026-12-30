/**
 * tests/challenger_gate2_mobile_topbar_regression.test.js
 * Regression test for reproducible mobile layout bug uncovered in Gate 2 Challenge (R2):
 * On mobile viewports (390x844 and 375x812), `.top-bar` overflows horizontally
 * (`scrollWidth > clientWidth`) when `#dataFreshnessBadge` is visible alongside
 * `.section-title` and action buttons (`#btnRefreshActiveView`, `#themeToggleBtn`),
 * clipping `#themeToggleBtn` (and `#btnRefreshActiveView` at 375px) off the right edge.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { TestServer } = require('./helpers/setup');

const CHROME_PATH = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const HAS_CHROME = fs.existsSync(CHROME_PATH);
const PROJECT_DIR = path.resolve(__dirname, '..');

function forceKillProcessTree(proc) {
  if (!proc || proc.pid === undefined || proc.exitCode !== null) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {}
  } else {
    try { proc.kill('SIGTERM'); } catch {}
    try { proc.kill('SIGKILL'); } catch {}
  }
}

function launchChromeAndGetWs(chromePath, userDataDir, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(chromePath, [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--window-size=390,844',
      'about:blank'
    ], { stdio: ['ignore', 'ignore', 'pipe'] });

    let stderrBuf = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        forceKillProcessTree(proc);
        reject(new Error(`Timed out waiting for Chrome DevTools WS. stderr=${stderrBuf}`));
      }
    }, timeoutMs);

    proc.once('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Chrome exited prematurely (${code}): ${stderrBuf}`));
      }
    });

    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ proc, browserWsUrl: m[1] });
      }
    });
  });
}

async function resolvePageWsUrl(browserWsUrl) {
  const parsed = new URL(browserWsUrl);
  const httpBase = `http://${parsed.host}`;
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(`${httpBase}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Could not resolve Chrome page WS URL');
}

describe('Gate 2 Regression (R2 Mobile): .top-bar no debe desbordar ni recortar botones en móvil', () => {
  const testServer = new TestServer();
  let chromeProc = null;
  let cdp = null;
  let tempRoot = null;

  before(async () => {
    if (!HAS_CHROME) return;
    await testServer.start();
    const { CDPClient } = await import(
      'file://' + path.join(PROJECT_DIR, 'scripts', 'e2e_suite', 'cdp_client.mjs').replace(/\\/g, '/')
    );
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bcra-topbar-reg-'));
    const userDataDir = path.join(tempRoot, 'chrome');
    fs.mkdirSync(userDataDir, { recursive: true });
    const launched = await launchChromeAndGetWs(CHROME_PATH, userDataDir);
    chromeProc = launched.proc;
    const pageWsUrl = await resolvePageWsUrl(launched.browserWsUrl);
    cdp = new CDPClient(pageWsUrl);
    await cdp.connect();
    await cdp.init(tempRoot);
  });

  after(async () => {
    if (cdp) {
      try { cdp.close(); } catch {}
    }
    forceKillProcessTree(chromeProc);
    await testServer.stop();
    if (tempRoot) {
      try { fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
    }
  });

  for (const vp of [
    { width: 390, height: 844 },
    { width: 375, height: 812 }
  ]) {
    it(`Mantiene .top-bar, #btnRefreshActiveView y #themeToggleBtn dentro del viewport en ${vp.width}x${vp.height}`, { skip: !HAS_CHROME }, async () => {
      await cdp.setViewport(vp.width, vp.height, true);
      await cdp.navigate(testServer.baseUrl);
      await cdp.waitForSelector('.nav-tab-btn[data-tab="bcra"]', { visible: true });

      const tabs = ['bcra', 'indec', 'dolares', 'byma', 'comparador', 'hipotecarios', 'consultas'];
      const violations = [];

      for (const tab of tabs) {
        await cdp.evalInPage((t) => {
          document.querySelector(`.nav-tab-btn[data-tab="${t}"]`)?.click();
          const badge = document.getElementById('dataFreshnessBadge');
          const badgeText = document.getElementById('dataFreshnessText');
          if (badge && badgeText) {
            badge.classList.remove('hidden');
            badgeText.textContent = 'BYMA • En vivo (12:00:00)';
          }
        }, tab);

        await new Promise((r) => setTimeout(r, 150));

        const check = await cdp.evalInPage(() => {
          const vw = window.innerWidth;
          const tb = document.querySelector('.top-bar');
          const refBtn = document.getElementById('btnRefreshActiveView');
          const thmBtn = document.getElementById('themeToggleBtn');
          const refRect = refBtn.getBoundingClientRect();
          const thmRect = thmBtn.getBoundingClientRect();
          return {
            vw,
            topBarScrollW: tb.scrollWidth,
            topBarClientW: tb.clientWidth,
            refRight: Math.round(refRect.right * 10) / 10,
            thmRight: Math.round(thmRect.right * 10) / 10,
            thmLeft: Math.round(thmRect.left * 10) / 10
          };
        });

        if (check.topBarScrollW > check.vw + 1 || check.refRight > check.vw + 1 || check.thmRight > check.vw + 1) {
          violations.push({ tab, ...check });
        }
      }

      assert.deepEqual(
        violations,
        [],
        `Desbordamiento/recorte en .top-bar a ${vp.width}x${vp.height}: ${JSON.stringify(violations)}`
      );
    });
  }
});
