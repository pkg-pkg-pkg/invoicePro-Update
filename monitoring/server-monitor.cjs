/**
 * Checks the live servers from outside and exits 1 when something is wrong, so the scheduled run fails and GitHub emails the owner.
 * No dependencies and no secrets. It only reads public addresses.
 *   node server-monitor.cjs
 *
 * A plain "200 OK" is not enough: the portal answers 200 with its own page for every address, so each check looks at the content.
 */
const tls = require('node:tls');

const TARGETS = [
  { name: 'API and database', url: 'https://api.prityvanya.com/ready', check: checkReady },
  { name: 'Web portal', url: 'https://app.prityvanya.com/', check: checkPortal },
  { name: 'Website', url: 'https://www.prityvanya.com/', check: checkPage },
];
const CERT_WARN_DAYS = 14;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, timeoutMs) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'server-monitor', 'cache-control': 'no-cache' } });
  const body = await res.text();
  return { status: res.status, type: res.headers.get('content-type') || '', body };
}

async function checkPage(url, timeoutMs) {
  const r = await get(url, timeoutMs);
  if (r.status !== 200) throw new Error(`answered ${r.status}`);
  if (!/<html/i.test(r.body)) throw new Error('answered 200 but not with a web page');
  return r;
}

/** /ready is answered by the API itself after it has asked the database. */
async function checkReady(url, timeoutMs) {
  const r = await get(url, timeoutMs);
  let status;
  try { status = JSON.parse(r.body).status; } catch { /* not JSON: something else is answering */ }
  if (r.status !== 200 || status !== 'ready') throw new Error(`answered ${r.status}, status "${status ?? 'not readable'}"`);
}

/** The page alone can load while its program file is missing after a half-finished deploy; users then see a blank screen. */
async function checkPortal(url, timeoutMs) {
  const page = await checkPage(url, timeoutMs);
  const src = page.body.match(/<script[^>]+type="module"[^>]+src="([^"]+)"/i)?.[1];
  if (!src) throw new Error('page has no program file');
  const js = await get(new URL(src, url).href, timeoutMs);
  if (js.status !== 200 || !/javascript/i.test(js.type)) throw new Error(`program file answered ${js.status} (${js.type || 'no type'})`);
}

function certDaysLeft(url, timeoutMs) {
  const { hostname, port, protocol } = new URL(url);
  if (protocol !== 'https:') return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: hostname, port: Number(port) || 443, servername: hostname }, () => {
      const until = new Date(socket.getPeerCertificate().valid_to).getTime();
      socket.end();
      resolve(Math.floor((until - Date.now()) / 86400000));
    });
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error('certificate check timed out')));
    socket.on('error', reject);
  });
}

function reason(e) {
  if (e?.name === 'TimeoutError') return 'no answer in time';
  return e?.cause?.code || e?.cause?.message || e?.message || String(e);
}

/** Tried a few times with a pause, so a short network hiccup does not raise an alarm. */
async function checkTarget(target, { attempts = 3, pauseMs = 20000, timeoutMs = 20000, certDays = certDaysLeft } = {}) {
  let error = '';
  for (let i = 0; i < attempts; i++) {
    if (i) await sleep(pauseMs);
    try {
      await target.check(target.url, timeoutMs);
      const days = await certDays(target.url, timeoutMs);
      if (days !== null && days < CERT_WARN_DAYS) return { name: target.name, url: target.url, ok: false, detail: `security certificate expires in ${days} days` };
      return { name: target.name, url: target.url, ok: true, detail: days === null ? 'ok' : `ok, certificate good for ${days} days` };
    } catch (e) {
      error = reason(e);
    }
  }
  return { name: target.name, url: target.url, ok: false, detail: `${error} (${attempts} tries)` };
}

async function main() {
  const results = await Promise.all(TARGETS.map((t) => checkTarget(t)));
  for (const r of results) {
    console.log(`${r.ok ? 'OK  ' : 'DOWN'} ${r.name} - ${r.detail} - ${r.url}`);
    if (!r.ok && process.env.GITHUB_ACTIONS) console.log(`::error title=${r.name}::${r.detail} - ${r.url}`);
  }
  if (results.some((r) => !r.ok)) process.exitCode = 1;
}

module.exports = { checkTarget, checkReady, checkPortal, checkPage, TARGETS };
if (require.main === module) void main();
