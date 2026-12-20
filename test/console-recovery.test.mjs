import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BrowserSession } from '../lib/browser.mjs';
import { DEFAULT_CONFIG } from '../lib/config.mjs';

const identity = { accountType: 'iam', username: 'alice', userId: 'u1' };
const stale = { id: 'stale', type: 'page', url: 'https://aicp.console.ksyun.com/#/taskDev', webSocketDebuggerUrl: 'ws://stale' };
const fresh = { id: 'fresh', type: 'page', url: DEFAULT_CONFIG.consoleUrl, webSocketDebuggerUrl: 'ws://fresh' };

async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'aicp-console-repair-'));
  const paths = { home, browserProfile: path.join(home, 'profile'), templates: path.join(home, 'templates'), edgeConfig: path.join(home, 'edge-config') };
  await mkdir(paths.browserProfile);
  t.after(() => rm(home, { recursive: true, force: true }));
  let clock = 0;
  const browser = new BrowserSession(DEFAULT_CONFIG, { paths, now: () => clock, sleep: async ms => { clock += ms; } });
  const state = { pages: [stale], created: 0, dispatched: 0, freshIdentity: identity, freshFails: false, operationFails: false };
  browser.withBrowser = async callback => callback();
  browser.version = async () => ({ Browser: 'Edg/fixture' });
  browser.targets = async () => state.pages;
  browser.createPage = async url => { assert.equal(url, DEFAULT_CONFIG.consoleUrl); state.created++; state.pages.push(fresh); return fresh.id; };
  browser.closeActiveBrowser = async () => assert.fail('Page recovery must keep the user browser alive');
  browser.recoverLogin = async () => assert.fail('A stuck page is not an expired login');
  browser.evaluate = async (target, expression) => {
    if (expression === 'document.readyState') return 'complete';
    if (expression.includes('get_user_brief')) {
      if (target.id === stale.id || state.freshFails) throw new Error('Runtime.evaluate 执行超时');
      return { status: 200, ok: true, authenticated: true, ...state.freshIdentity };
    }
    state.dispatched++;
    assert.equal(target.id, fresh.id);
    if (state.operationFails) throw new Error('Runtime.evaluate 执行超时');
    return { status: 200, text: JSON.stringify({ data: { created: 'fixture' } }) };
  };
  await browser.rememberIdentity(identity);
  return { browser, state };
}

test('concurrent identity checks reopen a stuck console once and retain the original tab', async t => {
  const { browser, state } = await fixture(t);
  const results = await Promise.all(Array.from({ length: 5 }, () => browser.currentUser()));
  assert.deepEqual(results, Array(5).fill(identity));
  assert.equal(state.created, 1);
  assert.deepEqual(state.pages, [stale, fresh]);
  assert.equal(await browser.waitForConsoleTarget(), fresh);
  assert.equal(await browser.waitForAicpTarget(), fresh);
  assert.deepEqual((await browser.loginState()).identity, identity);
});

test('the login button can repair an already-running browser without entering credentials', async t => {
  const { browser, state } = await fixture(t);
  const status = await browser.launchLogin();
  assert.equal(status.alreadyRunning, true);
  assert.equal(status.authenticated, true);
  assert.equal(state.created, 1);
  assert.equal(state.dispatched, 0);
});

test('check-only identity requests do not reopen pages or start login recovery', async t => {
  const { browser, state } = await fixture(t);
  await assert.rejects(browser.currentUser({ autoLogin: false }), { code: 'CONSOLE_UNRESPONSIVE' });
  assert.equal(state.created, 0);
});

test('a repaired identity preflight dispatches the original mutation only once on the verified page', async t => {
  const { browser, state } = await fixture(t);
  assert.deepEqual(await browser.graphql('Create', 'mutation Create { created }', {}), { created: 'fixture' });
  assert.equal(state.created, 1);
  assert.equal(state.dispatched, 1);
});

test('a changed account after page repair blocks cloud dispatch and keeps the previous identity', async t => {
  const { browser, state } = await fixture(t);
  state.freshIdentity = { ...identity, userId: 'u2' };
  await assert.rejects(browser.graphql('Create', 'mutation Create { created }', {}), { code: 'LOGIN_ACCOUNT_CHANGED' });
  assert.equal(state.dispatched, 0);
  assert.deepEqual((await browser.loginState()).identity, identity);
});

test('a timeout after a mutation was dispatched never reopens a page or replays the operation', async t => {
  const { browser, state } = await fixture(t);
  state.pages = [fresh]; state.operationFails = true;
  await assert.rejects(browser.graphql('Create', 'mutation Create { created }', {}), /Runtime.evaluate 执行超时/);
  assert.equal(state.created, 0);
  assert.equal(state.dispatched, 1);
});

test('repeated identity timeouts do not create a stream of new tabs or claim authentication', async t => {
  const { browser, state } = await fixture(t);
  state.freshFails = true;
  for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(browser.currentUser(), { code: 'CONSOLE_UNRESPONSIVE' });
  assert.equal(state.created, 1);
  assert.equal(state.dispatched, 0);
});

test('identity permission errors are preserved without page replacement or password submission', async t => {
  const { browser, state } = await fixture(t);
  browser.evaluate = async () => ({ status: 403, authenticated: false });
  await assert.rejects(browser.currentUser(), /HTTP 403/);
  assert.equal(state.created, 0);
});

test('multi-zombie tabs recover in one CLI run and persist preferred tab across CLI invocations', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'aicp-multi-zombie-'));
  const paths = { home, browserProfile: path.join(home, 'profile'), templates: path.join(home, 'templates'), edgeConfig: path.join(home, 'edge-config') };
  await mkdir(paths.browserProfile);
  t.after(() => rm(home, { recursive: true, force: true }));

  let clock = 1000;
  const stale1 = { id: 'stale-1', type: 'page', url: DEFAULT_CONFIG.consoleUrl, webSocketDebuggerUrl: 'ws://s1' };
  const stale2 = { id: 'stale-2', type: 'page', url: DEFAULT_CONFIG.consoleUrl, webSocketDebuggerUrl: 'ws://s2' };
  const stale3 = { id: 'stale-3', type: 'page', url: DEFAULT_CONFIG.consoleUrl, webSocketDebuggerUrl: 'ws://s3' };
  const fresh1 = { id: 'fresh-1', type: 'page', url: DEFAULT_CONFIG.consoleUrl, webSocketDebuggerUrl: 'ws://f1' };
  const fresh2 = { id: 'fresh-2', type: 'page', url: DEFAULT_CONFIG.consoleUrl, webSocketDebuggerUrl: 'ws://f2' };

  const pages = [stale1, stale2, stale3];
  const closed = [];
  const probed = [];
  let fresh1Frozen = false;

  const makeCliSession = () => {
    const b = new BrowserSession(DEFAULT_CONFIG, { paths, now: () => clock, sleep: async ms => { clock += ms; } });
    b.withBrowser = async cb => cb();
    b.version = async () => ({ Browser: 'Edg/fixture' });
    b.targets = async () => [...pages];
    b.closeTarget = async id => {
      closed.push(id);
      const idx = pages.findIndex(p => p.id === id);
      if (idx >= 0) pages.splice(idx, 1);
    };
    b.createPage = async () => {
      const next = pages.some(p => p.id === fresh1.id) || closed.includes(fresh1.id) ? fresh2 : fresh1;
      pages.push(next);
      return next.id;
    };
    b.recoverLogin = async () => assert.fail('frozen console tabs must not trigger password login');
    b.evaluate = async (target, expression) => {
      probed.push(`${target.id}:${expression === 'document.readyState' ? 'ready' : 'user'}`);
      const isDead = [stale1.id, stale2.id, stale3.id].includes(target.id) || (fresh1Frozen && target.id === fresh1.id);
      if (isDead) throw new Error('Runtime.evaluate 执行超时');
      if (expression === 'document.readyState') return 'complete';
      return { status: 200, ok: true, authenticated: true, ...identity };
    };
    return b;
  };

  // CLI run 1: 3 accumulated zombie tabs -> drains all 3, creates fresh1, succeeds!
  const cli1 = makeCliSession();
  await cli1.rememberIdentity(identity);
  assert.deepEqual(await cli1.currentUser(), identity);
  assert.ok(pages.some(p => p.id === fresh1.id));

  // CLI run 2 (brand-new process!): loads persisted console-state.json -> hits fresh1 directly!
  probed.length = 0;
  const cli2 = makeCliSession();
  assert.deepEqual(await cli2.currentUser(), identity);
  assert.deepEqual(probed, ['fresh-1:user']);

  // CLI run 3: after 2 minutes, managed fresh1 freezes -> closes managed fresh1, opens fresh2, keeps user tabs!
  clock += 120000;
  fresh1Frozen = true;
  const cli3 = makeCliSession();
  assert.deepEqual(await cli3.currentUser(), identity);
  assert.deepEqual(closed, ['fresh-1']);
  assert.ok(pages.some(p => p.id === fresh2.id));
  assert.ok(pages.some(p => p.id === stale1.id));

  // CLI run 4: graphql() when all existing tabs are already persisted unresponsive -> repairs immediately without 25s wait!
  clock += 120000;
  const fresh3 = { id: 'fresh-3', type: 'page', url: DEFAULT_CONFIG.consoleUrl, webSocketDebuggerUrl: 'ws://f3' };
  const cli4 = makeCliSession();
  cli4.createPage = async () => { pages.push(fresh3); return fresh3.id; };
  cli4.evaluate = async (target, expression) => {
    if (target.id !== fresh3.id) throw new Error('Runtime.evaluate 执行超时');
    if (expression === 'document.readyState') return 'complete';
    if (expression.includes('get_user_brief')) return { status: 200, ok: true, authenticated: true, ...identity };
    return { status: 200, text: JSON.stringify({ data: { ok: true } }) };
  };
  assert.deepEqual(await cli4.graphql('Ping', 'query Ping { ok }', {}), { ok: true });
});

test('browserArgs include background anti-throttling and anti-sleeping flags', async t => {
  const { browser } = await fixture(t);
  const args = browser.runtimeAdapter.browserArgs();
  assert.ok(args.includes('--disable-background-timer-throttling'));
  assert.ok(args.includes('--disable-backgrounding-occluded-windows'));
  assert.ok(args.includes('--disable-renderer-backgrounding'));
  assert.ok(args.some(a => a.startsWith('--disable-features=') && a.includes('msEdgeSleepingTabs')));
});

test('console selection prefers the configured origin and excludes Grafana proxy pages', async t => {
  const { browser, state } = await fixture(t);
  state.pages = [{ ...fresh, id: 'monitor', url: 'https://ksp.console.ksyun.com/webide-proxy/grafana/cluster/kaic-dashboard' }, stale, fresh];
  assert.equal(await browser.waitForConsoleTarget(), fresh);
  assert.equal(await browser.waitForAicpTarget(), fresh);
});

test('selectConsoleTarget preserves Edge MRU order for same-origin tabs', async t => {
  const { browser } = await fixture(t);
  const active = { id: 'mru-first', type: 'page', url: DEFAULT_CONFIG.consoleUrl, webSocketDebuggerUrl: 'ws://mru-1' };
  const older = { id: 'mru-older', type: 'page', url: DEFAULT_CONFIG.consoleUrl, webSocketDebuggerUrl: 'ws://mru-2' };
  assert.equal(browser.runtimeAdapter.selectConsoleTarget([active, older]), active);
});

test('evaluate with wake=true activates lifecycle state and fails fast before dispatching main expression', async t => {
  const sent = [];
  let closed = 0;
  let probeHangs = false;
  const browser = new BrowserSession(DEFAULT_CONFIG, {
    connect: async () => ({
      send: async (method, params, timeout) => {
        sent.push({ method, params, timeout });
        if (method === 'Page.setWebLifecycleState') return {};
        if (probeHangs && params.expression.includes('setTimeout')) throw new Error('Runtime.evaluate 执行超时');
        return { result: { value: params.expression.includes('setTimeout') ? 1 : 'ok' } };
      },
      close: () => { closed += 1; },
    }),
  });
  const target = { webSocketDebuggerUrl: 'ws://wake-test' };
  assert.equal(await browser.evaluate(target, 'fetch("/api")', 15000, false, { wake: true }), 'ok');
  assert.deepEqual(sent.map(c => c.method), ['Page.setWebLifecycleState', 'Runtime.evaluate', 'Runtime.evaluate']);
  assert.deepEqual(sent[0].params, { state: 'active' });
  assert.equal(sent[1].timeout, 2000);
  assert.equal(sent[2].params.expression, 'fetch("/api")');

  sent.length = 0;
  probeHangs = true;
  await assert.rejects(browser.evaluate(target, 'mutationDispatch()', 60000, false, { wake: true }), /Runtime\.evaluate 执行超时/);
  assert.deepEqual(sent.map(c => c.method), ['Page.setWebLifecycleState', 'Runtime.evaluate']);
  assert.equal(closed, 2);
});
