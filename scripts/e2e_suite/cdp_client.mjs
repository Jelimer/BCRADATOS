/**
 * cdp_client.mjs
 * Zero-dependency Chrome DevTools Protocol (CDP) client built on Node 22 native WebSocket & fetch.
 * Provides telemetry capture (console.error, pageerror, HTTP >=400/500, Network.loadingFailed),
 * DOM/input helpers, viewport emulation, contrast calculation, download hooking, and Fetch interception.
 */

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function assert(condition, message) {
  if (!condition) {
    throw new Error(message || 'Assertion failed');
  }
}

/**
 * Parses Argentine Spanish formatted numbers (e.g. "$1.708,18", "1.425.800", "-2,4%", "+3.5%", "0,00").
 */
export function parseEsArNumber(text) {
  if (typeof text === 'number') return text;
  if (!text || typeof text !== 'string') return NaN;
  const cleaned = text
    .replace(/US\$|\$|%|pts|\/ mes|UVAs/gi, '')
    .replace(/\s+/g, '')
    .trim();
  if (!cleaned || cleaned === '-') return NaN;

  // Extract first numeric token
  const match = cleaned.match(/[+-]?\d[\d.,]*/);
  if (!match) return NaN;
  let numStr = match[0];

  if (numStr.includes(',')) {
    // es-AR style: dots are thousands, comma is decimal
    numStr = numStr.replace(/\./g, '').replace(',', '.');
  } else if (/^[+-]?\d{1,3}(\.\d{3})+$/.test(numStr)) {
    // Integer with thousands dots (e.g. 1.425.800)
    numStr = numStr.replace(/\./g, '');
  }
  return Number(numStr);
}

export function parseColor(cssColor) {
  if (!cssColor || typeof cssColor !== 'string') return null;
  const s = cssColor.trim().toLowerCase();
  if (s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };

  const rgbMatch = s.match(/^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/);
  if (rgbMatch) {
    let a = 1;
    if (rgbMatch[4] !== undefined) {
      a = rgbMatch[4].endsWith('%') ? parseFloat(rgbMatch[4]) / 100 : parseFloat(rgbMatch[4]);
    }
    return {
      r: Number(rgbMatch[1]),
      g: Number(rgbMatch[2]),
      b: Number(rgbMatch[3]),
      a
    };
  }

  const hexMatch = s.match(/^#([0-9a-f]{3,8})$/);
  if (hexMatch) {
    const h = hexMatch[1];
    if (h.length === 3) {
      return {
        r: parseInt(h[0] + h[0], 16),
        g: parseInt(h[1] + h[1], 16),
        b: parseInt(h[2] + h[2], 16),
        a: 1
      };
    }
    if (h.length === 6 || h.length === 8) {
      return {
        r: parseInt(h.slice(0, 2), 16),
        g: parseInt(h.slice(2, 4), 16),
        b: parseInt(h.slice(4, 6), 16),
        a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1
      };
    }
  }
  return null;
}

export function compositeOver(fg, bg) {
  const a = fg.a ?? 1;
  if (a >= 1) return { r: fg.r, g: fg.g, b: fg.b, a: 1 };
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1
  };
}

export function relativeLuminance(rgb) {
  const channel = (c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b);
}

export function contrastRatio(fgColor, bgColor) {
  const fg = typeof fgColor === 'string' ? parseColor(fgColor) : fgColor;
  const bg = typeof bgColor === 'string' ? parseColor(bgColor) : bgColor;
  if (!fg || !bg) return 0;
  const effBg = bg.a < 1 ? compositeOver(bg, { r: 255, g: 255, b: 255, a: 1 }) : bg;
  const effFg = fg.a < 1 ? compositeOver(fg, effBg) : fg;
  const l1 = relativeLuminance(effFg);
  const l2 = relativeLuminance(effBg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

const KEY_DEFS = {
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27, windowsVirtualKeyCode: 27 },
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9, windowsVirtualKeyCode: 9 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, windowsVirtualKeyCode: 40 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38, windowsVirtualKeyCode: 38 }
};

export class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;

    this._reqUrls = new Map();
    this._fetchHandler = null;
    this._fetchActive = false;
    this._activeTimers = new Set();
    this._loadWaiters = new Set();

    this.resetTelemetry();
  }

  resetTelemetry() {
    this.consoleErrors = [];
    this.consoleWarnings = [];
    this.pageErrors = [];
    this.httpResponses = [];
    this.httpErrors = [];
    this.failedRequests = [];
    this.apiResponses = [];
  }

  getTelemetry() {
    return {
      consoleErrors: [...this.consoleErrors],
      consoleWarnings: [...this.consoleWarnings],
      pageErrors: [...this.pageErrors],
      httpErrors: [...this.httpErrors],
      failedRequests: [...this.failedRequests],
      apiResponses: [...this.apiResponses]
    };
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const onOpen = () => {
        this.ws.removeEventListener('error', onErr);
        resolve();
      };
      const onErr = (err) => {
        this.ws.removeEventListener('open', onOpen);
        reject(err instanceof Error ? err : new Error('WebSocket connection failed'));
      };
      this.ws.addEventListener('open', onOpen, { once: true });
      this.ws.addEventListener('error', onErr, { once: true });
    });

    this.ws.addEventListener('message', (evt) => {
      let msg;
      try {
        msg = JSON.parse(evt.data);
      } catch {
        return;
      }

      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`CDP Error (${entry.method}): ${msg.error.message || JSON.stringify(msg.error)}`));
        } else {
          entry.resolve(msg.result);
        }
        return;
      }

      if (msg.method) {
        this._handleEvent(msg.method, msg.params || {});
      }
    });

    this.ws.addEventListener('close', () => {
      this.closed = true;
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`CDP WebSocket closed while awaiting ${entry.method}`));
        this.pending.delete(id);
      }
      for (const waiter of this._loadWaiters) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error('CDP WebSocket closed while awaiting Page.loadEventFired'));
      }
      this._loadWaiters.clear();
    });
  }

  _handleEvent(method, params) {
    if (method === 'Page.loadEventFired') {
      for (const waiter of this._loadWaiters) {
        clearTimeout(waiter.timer);
        waiter.resolve();
      }
      this._loadWaiters.clear();
    } else if (method === 'Runtime.consoleAPICalled') {
      const type = params.type;
      const text = (params.args || [])
        .map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type || ''))
        .join(' ');
      if (type === 'error') {
        this.consoleErrors.push({ text, timestamp: Date.now() });
      } else if (type === 'warning') {
        this.consoleWarnings.push({ text, timestamp: Date.now() });
      }
    } else if (method === 'Runtime.exceptionThrown') {
      const details = params.exceptionDetails || {};
      const text = details.exception?.description || details.text || 'Uncaught page exception';
      this.pageErrors.push({ text, timestamp: Date.now() });
    } else if (method === 'Network.requestWillBeSent') {
      this._reqUrls.set(params.requestId, params.request?.url || '');
    } else if (method === 'Network.responseReceived') {
      const url = params.response?.url || '';
      const status = params.response?.status ?? 0;
      const statusText = params.response?.statusText || '';
      const isLocal = url.includes('127.0.0.1') || url.includes('localhost');
      const isApi = url.includes('/api/');
      const rec = { requestId: params.requestId, url, status, statusText, isLocal, isApi };
      this.httpResponses.push(rec);
      if (isApi) {
        this.apiResponses.push(rec);
      }
      if (status >= 400) {
        this.httpErrors.push(rec);
      }
    } else if (method === 'Network.loadingFailed') {
      const url = this._reqUrls.get(params.requestId) || 'unknown';
      const isLocal = url.includes('127.0.0.1') || url.includes('localhost');
      const isApi = url.includes('/api/');
      this.failedRequests.push({
        url,
        errorText: params.errorText || 'unknown',
        canceled: Boolean(params.canceled),
        isLocal,
        isApi
      });
    } else if (method === 'Fetch.requestPaused') {
      this._onFetchPaused(params);
    }
  }

  async _onFetchPaused(params) {
    const { requestId, request } = params;
    const url = request?.url || '';
    const handler = this._fetchHandler;
    if (!handler) {
      await this.send('Fetch.continueRequest', { requestId }).catch(() => {});
      return;
    }

    try {
      const decision = await handler({ requestId, request, url });
      if (this.closed || !this._fetchActive) {
        await this.send('Fetch.continueRequest', { requestId }).catch(() => {});
        return;
      }
      if (!decision) {
        await this.send('Fetch.continueRequest', { requestId }).catch(() => {});
        return;
      }
      if (decision.delayMs && decision.delayMs > 0) {
        await new Promise((resolve) => {
          const entry = { timer: null, resolve };
          entry.timer = setTimeout(() => {
            this._activeTimers.delete(entry);
            resolve();
          }, decision.delayMs);
          this._activeTimers.add(entry);
        });
      }
      if (this.closed || !this._fetchActive) return;

      if (decision.failReason) {
        await this.send('Fetch.failRequest', {
          requestId,
          errorReason: decision.failReason
        }).catch(() => {});
        return;
      }

      if (decision.body !== undefined) {
        const rawBody = typeof decision.body === 'string' ? decision.body : JSON.stringify(decision.body);
        const headersObj = {
          'Content-Type': 'application/json; charset=utf-8',
          ...(decision.headers || {})
        };
        const responseHeaders = Object.entries(headersObj).map(([name, value]) => ({
          name,
          value: String(value)
        }));
        await this.send('Fetch.fulfillRequest', {
          requestId,
          responseCode: decision.status || 200,
          responseHeaders,
          body: Buffer.from(rawBody, 'utf8').toString('base64')
        }).catch(() => {});
        return;
      }

      await this.send('Fetch.continueRequest', { requestId }).catch(() => {});
    } catch {
      await this.send('Fetch.continueRequest', { requestId }).catch(() => {});
    }
  }

  send(method, params = {}, timeoutMs = 30000) {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`Cannot send ${method}: WebSocket not open`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP command timed out after ${timeoutMs}ms: ${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async init(downloadDir = null) {
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('Network.enable');
    await this.send('DOM.enable');
    if (downloadDir) {
      await this.setDownloadDir(downloadDir);
    }
  }

  async setDownloadDir(dir) {
    try {
      await this.send('Browser.setDownloadBehavior', {
        behavior: 'allow',
        downloadPath: dir,
        eventsEnabled: true
      });
    } catch {
      await this.send('Page.setDownloadBehavior', {
        behavior: 'allow',
        downloadPath: dir
      }).catch(() => {});
    }
  }

  async setViewport(width, height, mobile = false) {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: mobile ? 2 : 1,
      mobile
    });
  }

  async setFetchInterceptor(handlerFn, patterns = [{ urlPattern: '*/api/*', requestStage: 'Request' }]) {
    this._fetchHandler = handlerFn;
    this._fetchActive = true;
    await this.send('Fetch.enable', { patterns });
  }

  async clearFetchInterceptor() {
    for (const entry of this._activeTimers) {
      clearTimeout(entry.timer);
      entry.resolve();
    }
    this._activeTimers.clear();
    this._fetchHandler = null;
    if (this._fetchActive) {
      this._fetchActive = false;
      await this.send('Fetch.disable').catch(() => {});
    }
  }

  _waitForLoadEvent(timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const entry = { timer: null, resolve, reject };
      entry.timer = setTimeout(() => {
        this._loadWaiters.delete(entry);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for Page.loadEventFired`));
      }, timeoutMs);
      this._loadWaiters.add(entry);
    });
  }

  async navigate(url, waitReady = true) {
    if (waitReady) {
      try {
        await this.evalInPage(() => {
          window.__e2ePrevDocMarker = true;
        });
      } catch {}
      const loadPromise = this._waitForLoadEvent(15000);
      const navRes = await this.send('Page.navigate', { url });
      if (navRes?.errorText) {
        // Cancel pending load waiter cleanly
        loadPromise.catch(() => {});
        throw new Error(`Navigation error for ${url}: ${navRes.errorText}`);
      }
      await loadPromise;
      await this.waitForFunction(() => !window.__e2ePrevDocMarker && document.readyState === 'complete', {
        timeout: 15000,
        message: `Page did not reach readyState=complete for ${url}`
      });
      await this.installDownloadHook();
    } else {
      await this.send('Page.navigate', { url });
    }
  }

  async evalInPage(fnOrExpression, ...args) {
    const expression =
      typeof fnOrExpression === 'function'
        ? `(${fnOrExpression.toString()})(...${JSON.stringify(args)})`
        : String(fnOrExpression);

    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    });

    if (res.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        JSON.stringify(res.exceptionDetails);
      throw new Error(`Page evaluation error: ${desc}`);
    }
    return res.result?.value;
  }

  async waitForFunction(fn, { timeout = 20000, interval = 100, args = [], message = 'waitForFunction timed out' } = {}) {
    const start = Date.now();
    let lastErr = null;
    while (Date.now() - start < timeout) {
      try {
        const result = await this.evalInPage(fn, ...args);
        if (result) return result;
      } catch (err) {
        lastErr = err;
      }
      await sleep(interval);
    }
    throw new Error(lastErr ? `${message} (last error: ${lastErr.message})` : message);
  }

  async waitForSelector(selector, { visible = false, timeout = 20000 } = {}) {
    return this.waitForFunction(
      (sel, needVisible) => {
        const el = document.querySelector(sel);
        if (!el) return false;
        if (!needVisible) return true;
        if (el.classList.contains('hidden')) return false;
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 || rect.height > 0;
      },
      { timeout, args: [selector, visible], message: `Selector timeout: ${selector} (visible=${visible})` }
    );
  }

  async click(selector) {
    const deadline = Date.now() + 650;
    let lastRes = null;
    while (true) {
      const res = await this.evalInPage((sel) => {
        const el = document.querySelector(sel);
        if (!el) return { ok: false, retryable: false, reason: 'element not found' };
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden') {
          return { ok: false, retryable: false, reason: `element hidden (display=${st.display}, visibility=${st.visibility})` };
        }
        el.scrollIntoView({ block: 'center', inline: 'nearest' });
        const rect = el.getBoundingClientRect();
        if (!(rect.width > 0 && rect.height > 0)) {
          return { ok: false, retryable: false, reason: `element has zero bounding rect (${rect.width}x${rect.height})` };
        }
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        if (!hit || (hit !== el && !el.contains(hit))) {
          const hitDesc = hit
            ? `${hit.tagName.toLowerCase()}${hit.id ? '#' + hit.id : ''}${hit.className ? '.' + String(hit.className).trim().replace(/\s+/g, '.') : ''}`
            : 'null';
          return { ok: false, retryable: true, reason: `element occluded at (${Math.round(cx)},${Math.round(cy)}) by ${hitDesc}` };
        }
        el.click();
        return { ok: true };
      }, selector);

      if (res && res.ok) return;
      lastRes = res;
      if (!res?.retryable || Date.now() >= deadline) {
        assert(false, `click(${selector}) failed: ${lastRes?.reason || 'unknown'}`);
      }
      await sleep(50);
    }
  }

  async fill(selector, value) {
    const found = await this.evalInPage((sel, val) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      el.focus();
      el.value = val;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }, selector, String(value));
    assert(found, `fill(): element not found: ${selector}`);
  }

  async type(selector, value) {
    await this.fill(selector, value);
  }

  async selectValue(selector, value) {
    const res = await this.evalInPage((sel, val) => {
      const el = document.querySelector(sel);
      if (!el) return { ok: false, reason: 'element not found' };
      el.value = val;
      if (el.value !== String(val)) {
        return { ok: false, reason: `option "${val}" not found (actual="${el.value}")` };
      }
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true };
    }, selector, String(value));
    assert(res && res.ok, `selectValue(${selector}, ${value}) failed: ${res?.reason || 'unknown'}`);
  }

  async pressKey(keyName) {
    const def = KEY_DEFS[keyName] || {
      key: keyName,
      code: keyName,
      keyCode: keyName.length === 1 ? keyName.toUpperCase().charCodeAt(0) : 0,
      windowsVirtualKeyCode: keyName.length === 1 ? keyName.toUpperCase().charCodeAt(0) : 0
    };
    const textProps = def.text ? { text: def.text, unmodifiedText: def.unmodifiedText ?? def.text } : {};
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.windowsVirtualKeyCode,
      nativeVirtualKeyCode: def.keyCode,
      ...textProps
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.windowsVirtualKeyCode,
      nativeVirtualKeyCode: def.keyCode,
      ...textProps
    });
  }

  async getComputedContrast(selector, bgSelector = null) {
    const data = await this.evalInPage((sel, bgSel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const style = getComputedStyle(el);

      const findBg = (node) => {
        let cur = node;
        while (cur && cur.nodeType === 1) {
          const bg = getComputedStyle(cur).backgroundColor;
          if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') {
            return bg;
          }
          cur = cur.parentElement;
        }
        return 'rgb(255, 255, 255)';
      };

      const bgNode = bgSel ? document.querySelector(bgSel) : el;
      return {
        color: style.color,
        backgroundColor: findBg(bgNode || el),
        ownBackgroundColor: style.backgroundColor
      };
    }, selector, bgSelector);

    if (!data) return null;
    return {
      ...data,
      ratio: contrastRatio(data.color, data.backgroundColor)
    };
  }

  async installDownloadHook() {
    await this.evalInPage(() => {
      if (window.__e2eDownloadHookInstalled) return;
      window.__e2eDownloadHookInstalled = true;
      window.__e2eDownloads = [];
      window.__e2eBlobMap = new Map();

      const origCreate = URL.createObjectURL.bind(URL);
      URL.createObjectURL = function (obj) {
        const url = origCreate(obj);
        if (obj && typeof obj.size === 'number') {
          const entry = { type: obj.type || '', size: obj.size, textPreview: null, _textPromise: null };
          if (typeof obj.text === 'function' && (!obj.type || obj.type.includes('csv') || obj.type.includes('text'))) {
            entry._textPromise = obj.text()
              .then((t) => {
                entry.textPreview = t.slice(0, 4000);
              })
              .catch(() => {});
          }
          window.__e2eBlobMap.set(url, entry);
        }
        return url;
      };

      const origClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        if (this.hasAttribute('download') || this.download) {
          const href = this.getAttribute('href') || this.href || '';
          const meta = window.__e2eBlobMap?.get(href) || null;
          window.__e2eDownloads.push({
            filename: this.download || this.getAttribute('download') || '',
            hrefPrefix: href.slice(0, 40),
            isDataUrl: href.startsWith('data:'),
            type: meta?.type || (href.startsWith('data:image/png') ? 'image/png' : ''),
            size: meta?.size ?? (href.startsWith('data:') ? href.length : 0),
            _meta: meta,
            timestamp: Date.now()
          });
        }
        return origClick.apply(this, arguments);
      };
    });
  }

  async getRecordedDownloads() {
    return (
      (await this.evalInPage(async () => {
        const list = window.__e2eDownloads || [];
        await Promise.all(list.map((d) => d._meta?._textPromise).filter(Boolean));
        return list.map((d) => ({
          filename: d.filename,
          hrefPrefix: d.hrefPrefix,
          isDataUrl: d.isDataUrl,
          type: d.type,
          size: d.size,
          textPreview: d._meta?.textPreview ?? null,
          timestamp: d.timestamp
        }));
      })) || []
    );
  }

  async clearRecordedDownloads() {
    await this.evalInPage(() => {
      window.__e2eDownloads = [];
    });
  }

  async getApiResponseJson(urlSubstring) {
    const matches = this.apiResponses.filter((r) => r.url.includes(urlSubstring));
    if (matches.length === 0) return null;
    const latest = matches[matches.length - 1];
    try {
      const res = await this.send('Network.getResponseBody', { requestId: latest.requestId });
      const text = res.base64Encoded ? Buffer.from(res.body, 'base64').toString('utf8') : res.body;
      return { status: latest.status, url: latest.url, body: JSON.parse(text) };
    } catch {
      return { status: latest.status, url: latest.url, body: null };
    }
  }

  async clearBrowserState(baseUrl, { theme = null } = {}) {
    await this.clearFetchInterceptor();
    await this.setViewport(1440, 900, false);
    // Clear origin storage before navigating when already on same origin
    try {
      const origin = await this.evalInPage(() => window.location.origin);
      if (origin && origin.startsWith('http')) {
        await this.evalInPage((desiredTheme) => {
          localStorage.clear();
          sessionStorage.clear();
          if (desiredTheme === 'light' || desiredTheme === 'dark') {
            localStorage.setItem('theme', desiredTheme);
          }
        }, theme);
      }
    } catch {}
    this.resetTelemetry();
    await this.navigate(baseUrl, true);
    if (theme) {
      const hasTheme = await this.evalInPage((t) => localStorage.getItem('theme') === t, theme);
      if (!hasTheme) {
        await this.evalInPage((desiredTheme) => {
          localStorage.clear();
          sessionStorage.clear();
          localStorage.setItem('theme', desiredTheme);
        }, theme);
        this.resetTelemetry();
        await this.navigate(baseUrl, true);
      }
    }
  }

  assertNoGlobalViolations({
    allowHttp5xx = false,
    allowHttp4xx = false,
    allowConsoleErrors = false,
    allowAborted = false,
    ignoreCdnFailures = false
  } = {}) {
    const isAllowed = (rule, item) => {
      if (typeof rule === 'function') return Boolean(rule(item));
      if (Array.isArray(rule)) {
        const target = item.url || item.text || '';
        return rule.some((pat) => target.includes(pat));
      }
      return Boolean(rule);
    };

    const problems = [];
    if (this.pageErrors.length > 0) {
      problems.push(`Uncaught pageerror(s): ${this.pageErrors.map((e) => e.text).join(' | ')}`);
    }
    const unexpectedConsole = this.consoleErrors.filter((e) => !isAllowed(allowConsoleErrors, e));
    if (unexpectedConsole.length > 0) {
      problems.push(`console.error(s): ${unexpectedConsole.map((e) => e.text).join(' | ')}`);
    }
    const fiveHundreds = this.httpErrors.filter(
      (r) => r.status >= 500 && (r.isLocal || !ignoreCdnFailures) && !isAllowed(allowHttp5xx, r)
    );
    if (fiveHundreds.length > 0) {
      problems.push(`HTTP >=500: ${fiveHundreds.map((r) => `${r.status} ${r.url}`).join(' | ')}`);
    }
    const fourHundreds = this.httpErrors.filter(
      (r) => r.status >= 400 && r.status < 500 && r.isLocal && !isAllowed(allowHttp4xx, r)
    );
    if (fourHundreds.length > 0) {
      problems.push(`Local HTTP 4xx: ${fourHundreds.map((r) => `${r.status} ${r.url}`).join(' | ')}`);
    }
    const aborted = this.failedRequests.filter(
      (r) => (r.isLocal || !ignoreCdnFailures) && !isAllowed(allowAborted, r)
    );
    if (aborted.length > 0) {
      problems.push(`Failed/aborted requests: ${aborted.map((r) => `${r.errorText} (${r.url})`).join(' | ')}`);
    }
    assert(problems.length === 0, problems.join('\n'));
  }

  close() {
    this.closed = true;
    for (const entry of this._activeTimers) {
      clearTimeout(entry.timer);
      entry.resolve();
    }
    this._activeTimers.clear();
    for (const waiter of this._loadWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('CDPClient closed'));
    }
    this._loadWaiters.clear();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
    }
  }
}
