// PJM aid – Cezanne bridge, page world: remembers the bearer token the Cezanne app sends (if any) and runs the calls
// requested by bridge.js with the page's own fetch (same origin: its cookies). Nothing is stored or sent elsewhere.
(() => {
  if (window.__pjmCezanneBridge) return;
  window.__pjmCezanneBridge = true;
  const API = '/CezanneHR/api/v1/';
  const isApi = (u) => typeof u === 'string' && u.includes(API);
  let auth = null;
  let ready = false;
  const markReady = () => {
    if (ready) return;
    ready = true;
    window.postMessage({ __pjm: 'ready' }, location.origin);
  };

  const X = XMLHttpRequest.prototype;
  const xOpen = X.open;
  const xSetHeader = X.setRequestHeader;
  const xSend = X.send;
  X.open = function (method, url, ...rest) {
    this.__pjmUrl = String(url);
    return xOpen.call(this, method, url, ...rest);
  };
  X.setRequestHeader = function (name, value) {
    if (String(name).toLowerCase() === 'authorization' && isApi(this.__pjmUrl)) auth = value;
    return xSetHeader.call(this, name, value);
  };
  X.send = function (...args) {
    if (isApi(this.__pjmUrl)) this.addEventListener('loadend', () => { if (this.status === 200) markReady(); });
    return xSend.apply(this, args);
  };
  const pageFetch = window.fetch;
  window.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
    if (isApi(url)) {
      const a = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get('authorization');
      if (a) auth = a;
    }
    const res = await pageFetch.apply(this, arguments);
    if (isApi(url) && res.status === 200) markReady();
    return res;
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function run(c) {
    if (new URL(c.url, location.href).origin !== location.origin) return { status: 0, text: 'refused: not a Cezanne URL' };
    for (let attempt = 0; ; attempt++) {
      const before = auth;
      const headers = { ...(c.headers || {}) };
      if (auth) headers.authorization = auth;
      let status = 0;
      let text = '';
      try {
        const r = await pageFetch(c.url, { method: c.method, headers, body: c.body ?? undefined, credentials: 'include' });
        status = r.status;
        text = await r.text();
        if (status === 200) markReady();
      } catch (err) {
        text = String(err);
      }
      if (status === 401 && attempt === 0) {
        // token expired: give the app a few seconds to renew it, then retry once
        for (let i = 0; i < 12 && auth === before; i++) await sleep(500);
        continue;
      }
      return { status, text };
    }
  }

  window.addEventListener('message', async (e) => {
    if (e.source !== window || !e.data || typeof e.data !== 'object') return;
    if (e.data.__pjm === 'ping' && ready) window.postMessage({ __pjm: 'ready' }, location.origin);
    if (e.data.__pjm === 'call') {
      const out = await run(e.data);
      window.postMessage({ __pjm: 'result', id: e.data.id, status: out.status, text: out.text }, location.origin);
    }
  });
})();
