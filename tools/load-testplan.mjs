#!/usr/bin/env node
// Loads a test plan into the app on the phone (localStorage), through adb and the Chrome debug port.
// Usage: node tools/load-testplan.mjs <plan.json>
// The app must be open in Chrome on the phone. With more than one phone, set ANDROID_SERIAL.
// DEVTOOLS_PORT=<port> uses a debug port that is already open, without adb (for a test on this computer).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { checkPlan } from '../app/testplan.js';

const APP = /iscooter-ix7-custom|localhost|127\.0\.0\.1/;
const adb = (...args) => execFileSync('adb', args, { encoding: 'utf8' }).trim();

// Runs in the page.
const load = (plan) => {
  const dash = window.__ix7 && window.__ix7.dash;
  if (!dash) return 'not the app';
  if (!dash.loadTestPlan) return 'the app on the phone is too old: update it first';
  dash.loadTestPlan(plan);
  return 'ok';
};

function evaluate(url, expression) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => { ws.close(); reject(new Error('the page does not answer: bring the app to the front')); }, 5000);
    ws.onerror = () => { clearTimeout(timer); reject(new Error('cannot connect to the page')); };
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
    ws.onmessage = (m) => {
      const { id, result, error } = JSON.parse(m.data);
      if (id !== 1) return;
      clearTimeout(timer);
      ws.close();
      const problem = error?.message || result.exceptionDetails?.exception?.description;
      if (problem) reject(new Error(problem)); else resolve(result.result.value);
    };
  });
}

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error('usage: node tools/load-testplan.mjs <plan.json>');
  const plan = checkPlan(JSON.parse(readFileSync(file, 'utf8')));
  const own = !process.env.DEVTOOLS_PORT;
  const port = own ? adb('forward', 'tcp:0', 'localabstract:chrome_devtools_remote') : process.env.DEVTOOLS_PORT;
  try {
    const pages = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json())
      .catch(() => { throw new Error('Chrome does not answer: open the app in Chrome on the phone'); });
    let why = 'the app is not open in Chrome on the phone';
    for (const p of pages.filter((x) => x.type === 'page' && APP.test(x.url))) {
      const res = await evaluate(p.webSocketDebuggerUrl, `(${load})(${JSON.stringify(plan)})`);
      if (res === 'ok') { console.log(`Loaded "${plan.name ?? 'Test plan'}" with ${plan.steps.length} steps.`); return; }
      why = res;
    }
    throw new Error(why);
  } finally {
    if (own) adb('forward', '--remove', `tcp:${port}`);
  }
}

main().catch((err) => { console.error(`Not loaded: ${err.message}`); process.exitCode = 1; });
