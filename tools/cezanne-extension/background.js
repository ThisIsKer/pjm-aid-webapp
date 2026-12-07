// PJM aid – Cezanne bridge: talks to the local PJM app (http://127.0.0.1:4310) for the Cezanne tab's content script.
// Requests from the extension background are not subject to CORS / local-network prompts (host_permissions).
const ext = globalThis.browser ?? globalThis.chrome;
const BASES = ['http://127.0.0.1:4310', 'http://localhost:4310'];
const APP_TABS = ['http://127.0.0.1:4310/*', 'http://localhost:4310/*', 'http://localhost:4200/*'];
let base = BASES[0];

async function post(path, body) {
  for (const b of [base, ...BASES.filter((x) => x !== base)]) {
    try {
      const r = await fetch(`${b}/api/cezanne/ext${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}),
      });
      base = b;
      return r.ok ? await r.json() : { error: `HTTP ${r.status}` };
    } catch {
      /* app not running on this address: try the next one */
    }
  }
  return { error: 'PJM app not reachable' };
}

/** After a request, bring the PJM app tab back to the front. */
async function focusApp() {
  try {
    const [tab] = await ext.tabs.query({ url: APP_TABS });
    if (tab?.id == null) return;
    await ext.tabs.update(tab.id, { active: true });
    if (tab.windowId != null) await ext.windows.update(tab.windowId, { focused: true });
  } catch {
    /* no PJM tab */
  }
}

ext.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'poll') {
    post('/poll').then(async (r) => {
      if (r?.focusApp) await focusApp();
      sendResponse(r);
    });
    return true;
  }
  if (msg?.type === 'result') {
    post('/result', msg.result).then(sendResponse);
    return true;
  }
  return false;
});
