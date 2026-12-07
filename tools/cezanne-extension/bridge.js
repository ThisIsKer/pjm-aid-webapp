// PJM aid – Cezanne bridge, isolated world: asks the PJM app (via the background) for the next Cezanne API call and has
// main.js run it inside the page. Starts once the Cezanne app is signed in (main.js saw a successful API answer).
(() => {
  const ext = globalThis.browser ?? globalThis.chrome;
  const pending = new Map();
  let ready = false;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || typeof e.data !== 'object') return;
    if (e.data.__pjm === 'ready') ready = true;
    if (e.data.__pjm === 'result') {
      const done = pending.get(e.data.id);
      if (done) {
        pending.delete(e.data.id);
        done({ status: e.data.status, text: e.data.text });
      }
    }
  });

  const run = (call) => new Promise((resolve) => {
    pending.set(call.id, resolve);
    window.postMessage({ __pjm: 'call', id: call.id, url: call.url, method: call.method, headers: call.headers, body: call.body }, location.origin);
  });

  async function loop() {
    for (let i = 0; !ready && i < 90; i++) {
      window.postMessage({ __pjm: 'ping' }, location.origin);
      await sleep(1000);
    }
    for (;;) {
      let r = null;
      try {
        r = await ext.runtime.sendMessage({ type: 'poll' });
      } catch {
        r = null; // extension reloaded or app down
      }
      if (!r || r.error) {
        await sleep(5000);
        continue;
      }
      if (r.call) {
        const out = await run(r.call);
        try {
          await ext.runtime.sendMessage({ type: 'result', result: { id: r.call.id, status: out.status, text: out.text } });
        } catch {
          /* the app will time the call out */
        }
      }
    }
  }
  void loop();
})();
