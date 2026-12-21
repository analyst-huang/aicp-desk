import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BrowserSession } from "../lib/browser.mjs";
import { LoginError, expiredSession, isPassportUrl, loginPageStep } from "../lib/login.mjs";
const identity = { username: "alice", userId: "u1", accountType: "iam" };
const consolePage = { id: "console", type: "page", url: "https://aicp.console.ksyun.com/#/taskDev", webSocketDebuggerUrl: "ws://fixture" };
const passportPage = { id: "login", type: "page", url: "https://passport.ksyun.com/iam-login.html", webSocketDebuggerUrl: "ws://fixture" };
async function session(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "aicp-login-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const browser = new BrowserSession({ debugPort: 9337, consoleUrl: consolePage.url });
  browser.paths.home = home;
  browser.paths.browserProfile = path.join(home, "edge-profile");
  browser.authStatePath = path.join(home, "login-state.json");
  browser.withBrowser = async (callback) => callback();
  browser.waitForConsoleTarget = browser.waitForAicpTarget = async () => consolePage;
  browser.targets = async () => [];
  return browser;
}
// Execute the injected production function; stub only DOM primitives.
function fixture({ missing = false, challenge = false, skip = false, error = false, origin = "https://passport.ksyun.com" } = {}) {
  let passwords = 0, skips = 0;
  const elements = {};
  const doc = {
    location: { origin, pathname: "/iframe-login-iam.html" },
    defaultView: { getComputedStyle: () => ({ display: "block", visibility: "visible" }), Event: class {} },
    documentElement: { dataset: {} }, getElementById: (id) => elements[id],
    querySelectorAll: (selector) => selector === ".input-message-wrap" && error ? [element(typeof error === "string" ? error : "bad password")] : [],
  };
  function element(value = "", visible = true, click = () => {}) {
    return { value, textContent: value, ownerDocument: doc, disabled: false, getClientRects: () => visible ? [{}] : [], getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }), click, dispatchEvent() {} };
  }
  elements.authMethod = element("password"); elements.username = element("alice");
  elements.password = element(missing ? "" : "fixture-password"); elements.account_id = element("parent");
  elements.login = element("", true, () => passwords++); elements.skip = element("", skip, () => skips++);
  elements.mfaCode = element("", challenge);
  const run = (options = {}) => vm.runInNewContext(`(${loginPageStep.toString()})(${JSON.stringify(options)})`, { document: doc, location: doc.location });
  return { run, elements, doc, counts: () => [passwords, skips] };
}
test("passport matching rejects lookalikes and insecure pages", () => {
  assert.equal(isPassportUrl(passportPage.url), true);
  for (const url of ["https://passport.ksyun.com.evil.test", "https://evil.test/?passport.ksyun.com", "http://passport.ksyun.com", "bad"]) assert.equal(isPassportUrl(url), false);
});
test("saved password submits once and never leaves page", () => {
  const page = fixture(), result = page.run();
  assert.equal(result.state, "submitted");
  assert.equal(JSON.stringify(result).includes("fixture-password"), false);
  assert.equal(page.run({ submitted: true }).state, "waiting");
  assert.deepEqual(page.counts(), [1, 0]);
});
test("old submit marker is distinguished from the current bounded attempt", () => {
  const page = fixture({ error: true });
  page.doc.documentElement.dataset.aicpPasswordSubmitted = "true";
  assert.equal(page.run().state, "stale_submission");
  assert.equal(page.run({ submitted: true }).state, "login_failed");
  assert.deepEqual(page.counts(), [0, 0]);
});
test("retry replaces an old submitted page once before recovering", async (t) => {
  const browser = await session(t); let created = 0, steps = 0;
  const fresh = { ...passportPage, id: "fresh" };
  browser.targets = async () => steps >= 2 ? [consolePage] : [passportPage, ...(created ? [fresh] : [])];
  browser.createPage = async () => { created++; return fresh.id; };
  browser.evaluate = async (target) => {
    steps++;
    assert.equal(target.id, steps === 1 ? "login" : "fresh");
    return { state: steps === 1 ? "stale_submission" : "submitted" };
  };
  browser.fetchCurrentUser = async () => identity;
  assert.deepEqual(await browser.performLoginRecovery({ identity }, { interval: 0 }), identity);
  assert.equal(created, 1);
});
test("official optional skip precedes visible MFA and is clicked once", () => {
  const page = fixture({ challenge: true, skip: true });
  assert.equal(page.run().state, "skipped"); assert.equal(page.run().state, "waiting");
  assert.deepEqual(page.counts(), [0, 1]);
});
test("mandatory verification, missing credentials and form errors do not submit", () => {
  for (const [options, state] of [[{ challenge: true }, "verification_required"], [{ missing: true }, "credentials_missing"], [{ error: true }, "login_failed"], [{ origin: "https://evil.test" }, "unsupported"]]) {
    const page = fixture(options); assert.equal(page.run().state, state); assert.deepEqual(page.counts(), [0, 0]);
  }
});
test("IAM parent-account hint fills only the missing parent field", () => {
  const page = fixture(); page.elements.account_id.value = "";
  assert.equal(page.run().state, "credentials_missing");
  assert.equal(page.run({ accountId: "remembered-parent" }).state, "submitted");
  assert.equal(page.elements.account_id.value, "remembered-parent");
});
test("required-parent blur error can be corrected before a submit", () => {
  const page = fixture({ error: "请输入主账号" }); page.elements.account_id.value = "";
  assert.equal(page.run().field, "account_id");
  assert.equal(page.run({ accountId: "parent" }).state, "submitted");
  assert.equal(page.run({ submitted: true }).state, "login_failed");
  assert.deepEqual(page.counts(), [1, 0]);
});
test("missing IAM parent targets Saved info, with no credential values returned", () => {
  const page = fixture(); page.elements.account_id.value = "";
  page.elements.account_id.getBoundingClientRect = () => ({ left: 20, top: 30, width: 40, height: 10 });
  const result = page.run({ expectedUsername: "alice" });
  assert.equal(result.field, "account_id");
  assert.deepEqual(JSON.parse(JSON.stringify(result.focus)), { x: 40, y: 35 });
  assert.deepEqual(Array.from(result.missingFields), ["account_id"]);
  assert.deepEqual(page.counts(), [0, 0]);
  page.elements.account_id.value = "saved-parent";
  assert.equal(page.run({ expectedUsername: "alice" }).state, "submitted");
});
test("missing fields progress individually and empty username can be filled", () => {
  const page = fixture({ missing: true }); page.elements.username.value = ""; page.elements.account_id.value = "";
  assert.equal(page.run({ expectedUsername: "alice" }).field, "account_id");
  page.elements.account_id.value = "parent";
  assert.equal(page.run({ expectedUsername: "alice" }).field, "username");
  page.elements.username.value = "alice";
  assert.equal(page.run({ expectedUsername: "alice" }).field, "password");
  assert.deepEqual(page.counts(), [0, 0]);
});
test("different saved username stops before selecting missing parent", () => {
  const page = fixture(); page.elements.account_id.value = "";
  assert.equal(page.run({ expectedUsername: "bob" }).state, "account_selection_required");
  assert.deepEqual(page.counts(), [0, 0]);
});
test("recovery selects each missing field at most once and verifies the result", async (t) => {
  const browser = await session(t); await browser.rememberIdentity(identity);
  const selected = []; let step = 0;
  browser.targets = async () => step >= 4 ? [consolePage] : [passportPage];
  browser.evaluate = async () => ++step < 4
    ? { state: "credentials_missing", field: step < 3 ? "account_id" : "password", focus: { x: 10, y: 20 } }
    : { state: "submitted", accountId: "parent" };
  browser.focusLoginField = async () => selected.push(step);
  browser.fetchCurrentUser = async () => identity;
  assert.deepEqual(await browser.performLoginRecovery({ identity }, { interval: 0 }), identity);
  assert.deepEqual(selected, [1, 3]);
  assert.equal((await browser.loginState()).accountId, "parent");
});
test("same-origin iframe form is discovered", () => {
  const page = fixture();
  const parent = { location: { origin: "https://passport.ksyun.com", pathname: "/iam-login.html" }, defaultView: page.doc.defaultView };
  parent.querySelectorAll = () => [{ ownerDocument: parent, getClientRects: () => [{}], getBoundingClientRect: () => ({ left: 100, top: 50 }), contentDocument: page.doc }];
  assert.equal(vm.runInNewContext(`(${loginPageStep.toString()})()`, { document: parent, location: parent.location }).state, "submitted");
});
test("healthy session verifies identity without recovery", async (t) => {
  const browser = await session(t); browser.fetchCurrentUser = async () => identity;
  browser.recoverLogin = async () => assert.fail("unexpected login");
  assert.deepEqual(await browser.currentUser(), identity);
});
test("expiry recovers once; check mode never recovers", async (t) => {
  const browser = await session(t); let recovered = 0;
  browser.fetchCurrentUser = async () => { if (!recovered) throw expiredSession(); return identity; };
  browser.recoverLogin = async () => { recovered++; };
  await assert.rejects(browser.currentUser({ autoLogin: false }), { code: "AUTH_EXPIRED" });
  assert.equal(recovered, 0); assert.deepEqual(await browser.currentUser(), identity); assert.equal(recovered, 1);
});
test("concurrent callers and late failures share one recovery", async (t) => {
  const browser = await session(t); let attempts = 0;
  browser.performLoginRecovery = async () => { attempts++; await new Promise((r) => setTimeout(r, 20)); return identity; };
  await Promise.all([browser.recoverLogin(0), browser.recoverLogin(0), browser.recoverLogin(0)]);
  await browser.recoverLogin(0); assert.equal(attempts, 1);
});
test("failed recovery cooldown persists across instances", async (t) => {
  const browser = await session(t);
  browser.performLoginRecovery = async () => { throw new LoginError("LOGIN_FAILED", "登录失败", true); };
  await assert.rejects(browser.recoverLogin(), { code: "LOGIN_FAILED" });
  const second = await session(t); second.paths.home = browser.paths.home; second.authStatePath = browser.authStatePath;
  second.performLoginRecovery = async () => assert.fail("must honor cooldown");
  await assert.rejects(second.recoverLogin(), { code: "LOGIN_FAILED", requiresUserAction: true });
});
test("same-profile lock serializes processes", async (t) => {
  const first = await session(t), second = await session(t);
  second.paths.home = first.paths.home; second.authStatePath = first.authStatePath;
  const events = [];
  await Promise.all([
    first.withLoginLock(async () => { events.push("a:start"); await new Promise((r) => setTimeout(r, 20)); events.push("a:end"); }),
    second.withLoginLock(async () => { events.push("b:start"); events.push("b:end"); }),
  ]);
  assert.equal(events[0][0], events[1][0]);
});
test("logout suppresses recovery until explicitly enabled", async (t) => {
  const browser = await session(t); await browser.updateLoginState({ disabled: true });
  browser.performLoginRecovery = async () => identity;
  await assert.rejects(browser.recoverLogin(), { code: "AUTO_LOGIN_DISABLED" });
  await browser.enableAutoLogin(); assert.deepEqual(await browser.recoverLogin(), identity);
});
test("account change aborts recovery and preserves previous identity", async (t) => {
  const browser = await session(t); await browser.rememberIdentity(identity);
  await assert.rejects(browser.verifyRecoveredIdentity({ ...identity, userId: "u2" }), { code: "LOGIN_ACCOUNT_CHANGED" });
  assert.deepEqual((await browser.loginState()).identity, identity);
});
test("recovery submits, skips optional verification, then verifies identity", async (t) => {
  const browser = await session(t); await browser.rememberIdentity(identity); let steps = 0;
  browser.targets = async () => steps >= 2 ? [passportPage, consolePage] : [passportPage];
  browser.evaluate = async () => ({ state: ++steps === 1 ? "submitted" : "skipped" }); browser.fetchCurrentUser = async () => identity;
  assert.deepEqual(await browser.performLoginRecovery({ identity }, { interval: 0 }), identity); assert.equal(steps, 2);
});
test("required verification yields structured user-action reason", async (t) => {
  const browser = await session(t); browser.targets = async () => [passportPage];
  browser.evaluate = async () => ({ state: "verification_required" });
  await assert.rejects(browser.performLoginRecovery({ identity }, { interval: 0 }), { code: "LOGIN_VERIFICATION_REQUIRED", requiresUserAction: true });
});

test('an optional prompt can stay on Passport after Skip while the fresh tab verifies login', async t => {
  const browser = await session(t);
  await browser.rememberIdentity(identity);
  let created = 0;
  let step = 0;
  browser.targets = async () => [passportPage, ...(created ? [consolePage] : [])];
  browser.createPage = async url => { assert.equal(url, consolePage.url); created++; return consolePage.id; };
  browser.evaluate = async () => ({ state: ['submitted', 'skipped'][step++] || 'waiting' });
  browser.fetchCurrentUser = async page => { assert.equal(page.id, consolePage.id); return identity; };
  assert.deepEqual(await browser.performLoginRecovery({ identity }, { interval: 0 }), identity);
  assert.equal(created, 1);
});

test('a submitted form that stays on Passport is confirmed after a grace period', async t => {
  const browser = await session(t);
  let clock = 0;
  browser.dependencies.now = () => clock;
  browser.dependencies.sleep = async ms => { clock += ms; };
  let opened = 0;
  let submitted = false;
  browser.targets = async () => [passportPage, ...(opened ? [consolePage] : [])];
  browser.evaluate = async () => {
    if (submitted) return { state: 'waiting' };
    submitted = true;
    return { state: 'submitted' };
  };
  browser.createPage = async () => { assert.ok(clock >= 5000); opened++; return consolePage.id; };
  browser.fetchCurrentUser = async () => identity;
  assert.deepEqual(await browser.performLoginRecovery({ identity }), identity);
  assert.equal(opened, 1);
});

for (const outcome of ['verified', 'timeout', 'changed account']) {
  test(`a stuck login callback opens one confirmation tab: ${outcome}`, async t => {
    const browser = await session(t);
    await browser.rememberIdentity(identity);
    const stale = { ...consolePage, id: 'old' };
    const callback = { ...consolePage, id: passportPage.id };
    const fresh = { ...consolePage, id: 'confirmation' };
    let submissions = 0;
    let opened = 0;
    const probes = [];
    browser.targets = async () => [stale, submissions ? callback : passportPage, ...(opened ? [fresh] : [])];
    browser.evaluate = async page => {
      assert.equal(page.id, passportPage.id);
      submissions++;
      return { state: 'submitted' };
    };
    browser.createPage = async url => {
      assert.equal(url, consolePage.url);
      opened++;
      return fresh.id;
    };
    browser.fetchCurrentUser = async page => {
      probes.push(page.id);
      if (page.id !== fresh.id || outcome === 'timeout') throw new LoginError('CONSOLE_UNRESPONSIVE', 'timeout');
      return outcome === 'verified' ? identity : { ...identity, userId: 'other' };
    };
    const attempt = browser.performLoginRecovery({ identity }, { interval: 0 });
    if (outcome === 'verified') {
      assert.deepEqual(await attempt, identity);
      assert.equal(browser.runtimeAdapter.selectConsoleTarget(await browser.targets()), fresh);
    } else {
      await assert.rejects(attempt, { code: outcome === 'timeout' ? 'CONSOLE_UNRESPONSIVE' : 'LOGIN_ACCOUNT_CHANGED' });
    }
    assert.deepEqual(probes, [stale.id, callback.id, fresh.id]);
    assert.equal(submissions, 1);
    assert.equal(opened, 1);
    assert.deepEqual((await browser.loginState()).identity, identity);
  });
}
test("redirect or timeout alone never proves successful login", async (t) => {
  const browser = await session(t); browser.targets = async () => [passportPage]; browser.evaluate = async () => ({ state: "waiting" });
  await assert.rejects(browser.performLoginRecovery({ identity }, { timeout: 5, interval: 1 }), { code: "LOGIN_INTERACTION_REQUIRED" });
});
function graphqlSetup(browser) {
  browser.fetchCurrentUser = async () => identity; let recoveries = 0;
  browser.recoverLogin = async () => { recoveries++; }; return () => recoveries;
}
test("read retries once after an explicit expired-token response", async (t) => {
  const browser = await session(t), recoveries = graphqlSetup(browser); let calls = 0;
  browser.evaluate = async () => ++calls === 1 ? { status: 200, text: JSON.stringify({ errors: [{ message: "UserTokenEmpty" }] }) } : { status: 200, text: JSON.stringify({ data: { items: [] } }) };
  assert.deepEqual(await browser.graphql("List", "query List { items }", {}), { items: [] }); assert.equal(calls, 2); assert.equal(recoveries(), 1);
});
test("writes are never replayed after dispatch", async (t) => {
  const browser = await session(t), recoveries = graphqlSetup(browser); let calls = 0;
  browser.evaluate = async () => { calls++; return { status: 401, text: "" }; };
  await assert.rejects(browser.graphql("Create", "mutation Create { create }", {}), { code: "OPERATION_NOT_RETRIED" });
  assert.equal(calls, 1); assert.equal(recoveries(), 1);
});
test("network, permission and partial-data failures do not trigger login or replay", async (t) => {
  for (const response of [null, { status: 403, text: "denied" }, { status: 200, text: JSON.stringify({ data: { created: "id" }, errors: [{ message: "UserTokenEmpty" }] }) }]) {
    const browser = await session(t), recoveries = graphqlSetup(browser); let calls = 0;
    browser.evaluate = async () => { calls++; return response; };
    await assert.rejects(browser.graphql("Create", "mutation Create { create }", {})); assert.equal(calls, 1); assert.equal(recoveries(), 0);
  }
});
test("failed auth preflight prevents dispatching mutation", async (t) => {
  const browser = await session(t); browser.fetchCurrentUser = async () => { throw expiredSession(); };
  browser.recoverLogin = async () => { throw new LoginError("LOGIN_VERIFICATION_REQUIRED", "需要验证码", true); };
  browser.evaluate = async () => assert.fail("must not dispatch");
  await assert.rejects(browser.graphql("Create", "mutation Create { create }", {}), { code: "LOGIN_VERIFICATION_REQUIRED" });
});

test("failed recovery after write retains the no-replay instruction", async (t) => {
  const browser = await session(t); browser.fetchCurrentUser = async () => identity;
  browser.evaluate = async () => ({ status: 401, text: "" });
  browser.recoverLogin = async () => { throw new LoginError("LOGIN_VERIFICATION_REQUIRED", "需要验证码", true); };
  await assert.rejects(browser.graphql("Create", "mutation Create { create }", {}), { code: "OPERATION_NOT_RETRIED", requiresUserAction: true });
});
test("documents containing a mutation are not classified as safe reads", async (t) => {
  const browser = await session(t); graphqlSetup(browser); let calls = 0;
  browser.evaluate = async () => { calls++; return { status: 401, text: "" }; };
  await assert.rejects(browser.graphql("Create", "query List { items } mutation Create { create }", {}), { code: "OPERATION_NOT_RETRIED" });
  assert.equal(calls, 1);
});
test("concurrent identity probes do not collide when writing state", async (t) => {
  const browser = await session(t); browser.fetchCurrentUser = async () => identity;
  await Promise.all(Array.from({ length: 20 }, () => browser.currentUser()));
  assert.deepEqual((await browser.loginState()).identity, identity);
});
test("forced API-token recovery does not accept the old console identity", async (t) => {
  const browser = await session(t); await browser.rememberIdentity(identity);
  browser.targets = async () => [passportPage, consolePage];
  browser.fetchCurrentUser = async () => assert.fail("old identity must not satisfy forced login");
  browser.evaluate = async () => ({ state: "verification_required" });
  await assert.rejects(browser.performLoginRecovery({ identity }, { force: true }), { code: "LOGIN_VERIFICATION_REQUIRED" });
});
test("autofilled different account is not submitted", () => {
  const page = fixture();
  assert.equal(page.run({ expectedUsername: "bob" }).state, "account_selection_required");
  assert.deepEqual(page.counts(), [0, 0]);
});

test("manual authentication retains the last recovery failure and stage", async (t) => {
  const browser = await session(t);
  browser.performLoginRecovery = async () => {
    await browser.recoveryProgress({ stage: "credentials_missing" });
    throw new LoginError("LOGIN_CREDENTIALS_REQUIRED", "missing", true);
  };
  await assert.rejects(browser.recoverLogin(), { code: "LOGIN_CREDENTIALS_REQUIRED" });
  await browser.rememberIdentity(identity);
  await browser.enableAutoLogin();
  const { readFile } = await import("node:fs/promises");
  const record = JSON.parse(await readFile(`${browser.authStatePath}.recovery.json`, "utf8"));
  assert.equal(record.outcome, "failed");
  assert.equal(record.stage, "credentials_missing");
  assert.equal(record.code, "LOGIN_CREDENTIALS_REQUIRED");
});

test("IAM missing username is restored from expectedUsername once Edge autofills password", () => {
  const page = fixture();
  page.elements.account_id.value = "parent";
  page.elements.username.value = "";
  const result = page.run({ accountId: "parent", expectedUsername: "alice" });
  assert.equal(result.state, "submitted");
  assert.equal(page.elements.username.value, "alice");
  assert.deepEqual(page.counts(), [1, 0]);
});

test("IAM parent account leaked into username is corrected only when matching account_id", () => {
  const leaked = fixture();
  leaked.elements.account_id.value = "parent";
  leaked.elements.username.value = "parent";
  assert.equal(leaked.run({ accountId: "parent", expectedUsername: "alice" }).state, "submitted");
  assert.equal(leaked.elements.username.value, "alice");
  assert.deepEqual(leaked.counts(), [1, 0]);

  const differentUser = fixture();
  differentUser.elements.account_id.value = "parent";
  differentUser.elements.username.value = "charlie";
  assert.equal(differentUser.run({ accountId: "parent", expectedUsername: "alice" }).state, "account_selection_required");
  assert.deepEqual(differentUser.counts(), [0, 0]);
});

test("focusLoginField clicks and selects native autofill suggestion via ArrowDown and Enter", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "aicp-focus-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const calls = [];
  const browser = new BrowserSession({ debugPort: 9337, consoleUrl: consolePage.url }, {
    sleep: async () => {},
    connect: async () => ({
      send: async (method, params) => { calls.push({ method, params }); return {}; },
      close: () => { calls.push({ method: "close" }); },
    }),
  });
  await browser.runtimeAdapter.focusLoginField(passportPage, { x: 100, y: 200 });
  assert.deepEqual(
    calls.map(c => c.method === "Input.dispatchKeyEvent" ? `${c.params.type}:${c.params.key}` : c.method === "Input.dispatchMouseEvent" ? c.params.type : c.method),
    ["Page.bringToFront", "mousePressed", "mouseReleased", "rawKeyDown:ArrowDown", "keyUp:ArrowDown", "rawKeyDown:Enter", "char:Enter", "keyUp:Enter", "close"],
  );

  // Password field click must never send ArrowDown+Enter when selectSuggestion is false
  calls.length = 0;
  await browser.runtimeAdapter.focusLoginField(passportPage, { x: 100, y: 260 }, { selectSuggestion: false });
  assert.deepEqual(
    calls.map(c => c.method === "Input.dispatchMouseEvent" ? c.params.type : c.method),
    ["Page.bringToFront", "mousePressed", "mouseReleased", "close"],
  );
});

test("recovery passes selectSuggestion=false for password fields and true for text fields", async (t) => {
  const browser = await session(t); await browser.rememberIdentity(identity);
  const focusCalls = [];
  let step = 0;
  browser.targets = async () => step >= 3 ? [consolePage] : [passportPage];
  browser.evaluate = async () => ++step === 1
    ? { state: "credentials_missing", field: "username", missingFields: ["username", "password"], focus: { x: 10, y: 20 } }
    : step === 2
      ? { state: "credentials_missing", field: "password", missingFields: ["password"], focus: { x: 10, y: 50 } }
      : { state: "submitted", accountId: "parent" };
  browser.focusLoginField = async (_target, point, options) => { focusCalls.push({ point, options }); };
  browser.fetchCurrentUser = async () => identity;
  assert.deepEqual(await browser.performLoginRecovery({ identity }, { interval: 0 }), identity);
  assert.deepEqual(focusCalls, [
    { point: { x: 10, y: 20 }, options: { selectSuggestion: true } },
    { point: { x: 10, y: 50 }, options: { selectSuggestion: false } },
  ]);
});

test("recovery allows one delayed focus retry after 2s when async autofill attaches late", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "aicp-retry-focus-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  let clock = 1000;
  const browser = new BrowserSession({ debugPort: 9337, consoleUrl: consolePage.url }, {
    now: () => clock,
    sleep: async () => { clock += 1200; },
    readSavedParentAccount: async () => "parent",
  });
  browser.paths.home = home;
  browser.paths.browserProfile = path.join(home, "edge-profile");
  browser.authStatePath = path.join(home, "login-state.json");
  await browser.rememberIdentity(identity);
  let step = 0;
  const focusedAt = [];
  browser.targets = async () => step >= 4 ? [consolePage] : [passportPage];
  browser.evaluate = async () => ++step < 4
    ? { state: "credentials_missing", field: "username", missingFields: ["username"], focus: { x: 10, y: 20 } }
    : { state: "submitted", accountId: "parent" };
  browser.focusLoginField = async () => focusedAt.push(clock);
  browser.fetchCurrentUser = async () => identity;
  assert.deepEqual(await browser.performLoginRecovery({ identity }, { interval: 10 }), identity);
  assert.equal(focusedAt.length, 2);
  assert.ok(focusedAt[1] - focusedAt[0] >= 2000);
});

test("loginUrl resolves IAM parent account from Saved info when login-state omits accountId", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "aicp-login-url-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const browser = new BrowserSession({ debugPort: 9337, consoleUrl: consolePage.url }, {
    readSavedParentAccount: async () => "parent",
  });
  browser.paths.home = home;
  browser.paths.browserProfile = path.join(home, "edge-profile");
  browser.authStatePath = path.join(home, "login-state.json");
  await browser.rememberIdentity(identity);
  const url = new URL(await browser.authenticationAdapter.loginUrl());
  assert.equal(url.pathname, "/iam-login.html");
  assert.equal(url.searchParams.get("account_id"), "parent");
});

test("recovery closes superseded CLI-created passport tab once confirmation tab verifies", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "aicp-close-passport-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  let clock = 1000;
  const browser = new BrowserSession({ debugPort: 9337, consoleUrl: consolePage.url }, {
    now: () => clock,
    sleep: async () => { clock += 6000; },
  });
  browser.paths.home = home;
  browser.paths.browserProfile = path.join(home, "edge-profile");
  browser.authStatePath = path.join(home, "login-state.json");
  await browser.rememberIdentity(identity);
  const closed = [];
  let created = 0;
  const createdPassport = { ...passportPage, id: "created-passport" };
  const confirmedConsole = { ...consolePage, id: "confirmed-console" };
  browser.runtimeAdapter.closeTarget = async (id) => { closed.push(id); };
  browser.createPage = async (url) => {
    created += 1;
    return url.includes("passport") ? createdPassport.id : confirmedConsole.id;
  };
  browser.targets = async () => created === 0
    ? []
    : created === 1
      ? [createdPassport]
      : [createdPassport, confirmedConsole];
  browser.evaluate = async () => ({ state: "submitted", accountId: "parent" });
  browser.fetchCurrentUser = async (page) => {
    assert.equal(page.id, confirmedConsole.id);
    return identity;
  };
  assert.deepEqual(await browser.performLoginRecovery({ identity }, { interval: 10 }), identity);
  assert.equal(created, 2);
  assert.deepEqual(closed, [createdPassport.id]);
});
