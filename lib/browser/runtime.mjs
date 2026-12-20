import path from 'node:path';
import { exists, readJson, writeJsonAtomic } from '../paths.mjs';
import { LoginError, expiredSession, isPassportUrl } from '../login.mjs';
import { stopSpawnedChild } from './environment.mjs';
import { DEFAULT_CONSOLE_URL, isConsoleUrl } from '../console.mjs';

const UNRESPONSIVE_TAB_TTL_MS = 15 * 60 * 1000;

/** Owns browser processes, CDP calls and reference-counted leases; knows no authentication state. */
export class BrowserRuntime {
  /** @param {{config: import('../contracts.mjs').AppConfig, paths: ReturnType<typeof import('../paths.mjs').appPaths>, platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv,
   * dependencies: Pick<import('../browser.mjs').BrowserDependencies, 'now'|'sleep'|'connect'|'spawn'|'findEdge'|'ensureAppDirs'|'fetchJson'|'fetchText'|'cleanupSingletons'>}} dependencies */
  constructor({ config, paths, dependencies, platform = process.platform, env = process.env }) {
    this.config = config; this.paths = paths; this.dependencies = dependencies; this.platform = platform; this.env = env;
    this.baseUrl = `http://127.0.0.1:${config.debugPort}`;
    this.browserUsers = 0;
    this.browserStart = null;
    this.browserClose = null;
    this.preferredConsoleId = null;
    this.unresponsiveConsoleIds = new Set();
    this.unresponsiveConsoleAt = new Map();
    this.managedConsoleIds = new Set();
    this.consoleStatePath = paths?.home ? path.join(paths.home, 'console-state.json') : null;
    this.consoleStateLoaded = false;
    this.consoleRepair = null;
    this.lastConsoleRepairAt = null;
    this.lastRepairCreatedId = null;
  }

  async version() {
    try {
      return await this.dependencies.fetchJson(`${this.baseUrl}/json/version`, { timeout: 1000 });
    } catch {
      return null;
    }
  }

  async targets() {
    await this.loadConsoleState();
    try {
      return await this.dependencies.fetchJson(`${this.baseUrl}/json`, { timeout: 2000 });
    } catch {
      return [];
    }
  }

  async createTarget(url) {
    return this.dependencies.fetchJson(`${this.baseUrl}/json/new?${encodeURIComponent(url)}`, {
      method: "PUT",
      timeout: 5000,
    });
  }

  async activateTarget(targetId) {
    await this.dependencies.fetchText(`${this.baseUrl}/json/activate/${encodeURIComponent(targetId)}`, { timeout: 5000 });
  }

  async closeTarget(targetId) {
    await this.dependencies.fetchText(`${this.baseUrl}/json/close/${encodeURIComponent(targetId)}`, { timeout: 5000 });
  }

  /** @param {number} [timeout] @param {{signal?: AbortSignal}} [options] */
  async waitForVersion(timeout = 20000, { signal } = {}) {
    const startedAt = this.dependencies.now();
    while (this.dependencies.now() - startedAt < timeout) {
      signal?.throwIfAborted();
      const version = await this.version();
      signal?.throwIfAborted();
      if (version) {
        if (!String(version.Browser ?? "").toLowerCase().includes("edg")) {
          throw new Error(`端口 ${this.config.debugPort} 已被其他程序占用`);
        }
        return version;
      }
      await this.dependencies.sleep(200);
    }
    signal?.throwIfAborted();
    throw new Error("Edge 启动超时");
  }

  /** @param {import('node:child_process').ChildProcess} child @param {number} [timeout] */
  async waitForSpawnedBrowser(child, timeout = 20000) {
    const controller = new AbortController();
    const onError = error => controller.abort(error);
    // Keep handling errors until close, including asynchronous failures from kill().
    child.on('error', onError);
    child.once('close', () => child.off('error', onError));
    try {
      return await this.waitForVersion(timeout, { signal: controller.signal });
    } catch (error) {
      if (child.pid && child.exitCode === null) child.kill();
      throw error;
    }
  }

  async loadConsoleState() {
    if (this.consoleStateLoaded || !this.consoleStatePath) return;
    this.consoleStateLoaded = true;
    try {
      const saved = await readJson(this.consoleStatePath, null);
      if (!saved || typeof saved !== 'object') return;
      if (typeof saved.preferredConsoleId === 'string' && !this.preferredConsoleId) {
        this.preferredConsoleId = saved.preferredConsoleId;
      }
      if (Array.isArray(saved.managedConsoleIds)) {
        for (const id of saved.managedConsoleIds) {
          if (typeof id === 'string') this.managedConsoleIds.add(id);
        }
      }
      const now = this.dependencies.now();
      if (saved.unresponsive && typeof saved.unresponsive === 'object') {
        for (const [id, ts] of Object.entries(saved.unresponsive)) {
          const at = Number(ts);
          if (typeof id === 'string' && Number.isFinite(at) && now - at < UNRESPONSIVE_TAB_TTL_MS) {
            this.unresponsiveConsoleIds.add(id);
            this.unresponsiveConsoleAt.set(id, at);
          }
        }
      }
    } catch { /* Ignore missing or unreadable local tab-health cache. */ }
  }

  async persistConsoleState(liveTargets = null) {
    if (!this.consoleStatePath) return;
    const now = this.dependencies.now();
    const liveIds = Array.isArray(liveTargets) ? new Set(liveTargets.map(item => item.id)) : null;
    for (const [id, at] of this.unresponsiveConsoleAt.entries()) {
      if (now - at >= UNRESPONSIVE_TAB_TTL_MS || (liveIds && !liveIds.has(id))) {
        this.unresponsiveConsoleAt.delete(id);
        this.unresponsiveConsoleIds.delete(id);
      }
    }
    if (liveIds) {
      for (const id of [...this.unresponsiveConsoleIds]) {
        if (!liveIds.has(id)) this.unresponsiveConsoleIds.delete(id);
      }
      for (const id of [...this.managedConsoleIds]) {
        if (!liveIds.has(id)) this.managedConsoleIds.delete(id);
      }
      if (this.preferredConsoleId && !liveIds.has(this.preferredConsoleId)) {
        this.preferredConsoleId = null;
      }
    }
    const unresponsive = {};
    for (const id of this.unresponsiveConsoleIds) {
      unresponsive[id] = this.unresponsiveConsoleAt.get(id) ?? now;
    }
    try {
      await writeJsonAtomic(this.consoleStatePath, {
        preferredConsoleId: this.preferredConsoleId,
        managedConsoleIds: [...this.managedConsoleIds],
        unresponsive,
      });
    } catch { /* Best-effort cache write; never block cloud calls. */ }
  }

  markConsoleUnresponsive(id) {
    if (!id) return;
    this.unresponsiveConsoleIds.add(id);
    this.unresponsiveConsoleAt.set(id, this.dependencies.now());
    if (this.preferredConsoleId === id) this.preferredConsoleId = null;
  }

  preferConsoleTarget(id, { persist = true } = {}) {
    if (!id) return Promise.resolve();
    const changed = this.preferredConsoleId !== id || this.unresponsiveConsoleIds.has(id);
    this.preferredConsoleId = id;
    this.unresponsiveConsoleIds.delete(id);
    this.unresponsiveConsoleAt.delete(id);
    return persist && changed ? this.persistConsoleState() : Promise.resolve();
  }

  selectConsoleTarget(targets) {
    const candidates = targets.filter(item => item.type === 'page' && isConsoleUrl(item.url)
      && !this.unresponsiveConsoleIds.has(item.id));
    if (!candidates.length) return undefined;
    const preferredOrigin = new URL(isConsoleUrl(this.config.consoleUrl) ? this.config.consoleUrl : DEFAULT_CONSOLE_URL).origin;
    const preferred = this.preferredConsoleId && candidates.find(item => item.id === this.preferredConsoleId);
    if (preferred) return preferred;
    // Edge /json returns tabs in MRU order (visible/most-recently-active tab first).
    return candidates.find(item => new URL(item.url).origin === preferredOrigin) || candidates[0];
  }

  wasLastRepairFresh(id) {
    return Boolean(id && this.lastRepairCreatedId === id);
  }

  async isTargetResponsive(target, timeout = 1500) {
    if (!target?.webSocketDebuggerUrl) return false;
    try {
      const ready = await this.evaluate(target, 'document.readyState', timeout, false, { wake: true });
      return ready === 'interactive' || ready === 'complete';
    } catch {
      return false;
    }
  }

  // Reopen only the console page. Keep the browser, saved credentials and user tabs;
  // close only previously CLI-created stale tabs so unresponsive tabs never accumulate.
  async repairConsoleTarget(staleTarget) {
    await this.loadConsoleState();
    if (staleTarget?.id) {
      this.markConsoleUnresponsive(staleTarget.id);
      if (this.managedConsoleIds.has(staleTarget.id)) {
        this.managedConsoleIds.delete(staleTarget.id);
        await this.closeTarget(staleTarget.id).catch(() => {});
      }
    }
    this.consoleRepair ??= (async () => {
      this.lastRepairCreatedId = null;
      const liveTargets = await this.targets();
      while (true) {
        const existing = this.selectConsoleTarget(liveTargets);
        if (!existing) break;
        if (await this.isTargetResponsive(existing, 1500)) {
          await this.preferConsoleTarget(existing.id, { persist: false });
          await this.persistConsoleState(liveTargets);
          return existing;
        }
        this.markConsoleUnresponsive(existing.id);
        if (this.managedConsoleIds.has(existing.id)) {
          this.managedConsoleIds.delete(existing.id);
          await this.closeTarget(existing.id).catch(() => {});
        }
      }
      if (this.lastConsoleRepairAt !== null && this.dependencies.now() - this.lastConsoleRepairAt < 60000) {
        await this.persistConsoleState(liveTargets);
        throw new LoginError('CONSOLE_UNRESPONSIVE', '平台页面仍无响应，请稍后重试连接；已保留登录资料');
      }
      this.lastConsoleRepairAt = this.dependencies.now();
      const repairUrl = isConsoleUrl(this.env?.AICP_TRANSPORT_URL)
        ? this.env.AICP_TRANSPORT_URL
        : (isConsoleUrl(this.config.consoleUrl) ? this.config.consoleUrl : DEFAULT_CONSOLE_URL);
      const id = await this.createPage(repairUrl);
      this.managedConsoleIds.add(id);
      const started = this.dependencies.now();
      while (this.dependencies.now() - started < 20000) {
        const currentTargets = await this.targets();
        const target = currentTargets.find(item => item.id === id);
        if (target && isPassportUrl(target.url)) {
          this.managedConsoleIds.delete(id);
          throw expiredSession();
        }
        if (target && isConsoleUrl(target.url)) {
          if (await this.isTargetResponsive(target, 1500)) {
            this.lastRepairCreatedId = id;
            await this.preferConsoleTarget(id, { persist: false });
            await this.persistConsoleState(currentTargets);
            return target;
          }
        }
        await this.dependencies.sleep(250);
      }
      this.markConsoleUnresponsive(id);
      await this.persistConsoleState();
      throw new LoginError('CONSOLE_UNRESPONSIVE', '平台新页面加载超时，请检查网络后重试连接；已保留登录资料');
    })().finally(() => { this.consoleRepair = null; });
    return this.consoleRepair;
  }

  async waitForConsoleTarget(timeout = 25000) {
    await this.loadConsoleState();
    const startedAt = this.dependencies.now();
    while (this.dependencies.now() - startedAt < timeout) {
      const targets = await this.targets();
      const target = this.selectConsoleTarget(targets);
      if (target) return target;
      const staleConsole = targets.find((item) => item.type === "page" && isConsoleUrl(item.url));
      if (staleConsole) {
        const failure = new LoginError('CONSOLE_UNRESPONSIVE', '平台页面无响应，请重新连接；已保留登录资料');
        failure.consoleTarget = staleConsole;
        throw failure;
      }
      if (targets.some((item) => item.type === "page" && isPassportUrl(item.url))) {
        throw expiredSession();
      }
      await this.dependencies.sleep(250);
    }
    throw new LoginError("CONSOLE_NOT_FOUND", "未找到星流平台页面，可运行 aicp login --auto 恢复页面");
  }

  browserArgs({ headless = false, url = this.config.consoleUrl, passwordStore, noSandbox = false } = {}) {
    const args = [
      "--remote-debugging-address=127.0.0.1",
      `--remote-debugging-port=${this.config.debugPort}`,
      `--user-data-dir=${this.paths.browserProfile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling,msEdgeSleepingTabs",
      "--lang=zh-CN",
    ];
    if (headless) args.push("--headless=new", "--disable-gpu");
    if (passwordStore) args.push(`--password-store=${passwordStore}`);
    if (noSandbox) args.push("--no-sandbox");
    args.push(url);
    return args;
  }

  async browserEnvironment({ display } = {}) {
    if (this.platform !== "linux") return this.env;
    const locale = !this.env.LANG || /^(?:C|POSIX)$/i.test(this.env.LANG) ? "C.UTF-8" : this.env.LANG;
    const fontConfig = path.join(this.paths.runtime, "fonts.conf");
    const environment = {
      ...this.env,
      LANG: locale,
      LC_CTYPE: locale,
      XDG_CONFIG_HOME: this.paths.edgeConfig,
      ...(await exists(fontConfig) ? { FONTCONFIG_FILE: fontConfig } : {}),
      ...(display ? { DISPLAY: display } : {}),
    };
    if (display) delete environment.WAYLAND_DISPLAY;
    return environment;
  }

  async startInteractive({ display, passwordStore, url = this.config.consoleUrl } = {}) {
    await this.dependencies.ensureAppDirs(this.paths);
    const running = await this.version();
    if (running) return { alreadyRunning: true, port: this.config.debugPort };
    const staleSingletons = await this.dependencies.cleanupSingletons({ profilePath: this.paths.browserProfile });
    const edge = await this.dependencies.findEdge(this.config);
    const effectivePasswordStore = passwordStore || (await exists(this.paths.remoteUiProfile) ? "basic" : undefined);
    const noSandbox = await exists(path.join(this.paths.runtime, "allow-no-sandbox"));
    const browserEnvironment = await this.browserEnvironment({ display });
    const child = this.dependencies.spawn(edge, this.browserArgs({ headless: false, url, passwordStore: effectivePasswordStore, noSandbox }), {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
      env: browserEnvironment,
    });
    child.unref();
    await this.waitForSpawnedBrowser(child);
    if (effectivePasswordStore === "basic") {
      await writeJsonAtomic(this.paths.remoteUiProfile, { passwordStore: "basic", createdAt: new Date(this.dependencies.now()).toISOString() });
    }
    return {
      alreadyRunning: false,
      port: this.config.debugPort,
      ...(staleSingletons.cleaned ? { staleSingletons } : {}),
    };
  }

  async launchHeadless() {
    await this.dependencies.ensureAppDirs(this.paths);
    if (await this.version()) return { spawned: false, child: null };
    if (!(await exists(this.paths.browserProfile))) {
      throw new LoginError("LOGIN_REQUIRED", "尚未保存登录资料，请运行 aicp login，在专用 Edge 中完成首次登录", true);
    }
    const staleSingletons = await this.dependencies.cleanupSingletons({ profilePath: this.paths.browserProfile });
    const edge = await this.dependencies.findEdge(this.config);
    const passwordStore = await exists(this.paths.remoteUiProfile) ? "basic" : undefined;
    const noSandbox = await exists(path.join(this.paths.runtime, "allow-no-sandbox"));
    const browserEnvironment = await this.browserEnvironment();
    const child = this.dependencies.spawn(edge, this.browserArgs({ headless: true, passwordStore, noSandbox }), {
      detached: false,
      stdio: "ignore",
      windowsHide: true,
      env: browserEnvironment,
    });
    await this.waitForSpawnedBrowser(child, 30000);
    return {
      spawned: true,
      child,
      ...(staleSingletons.cleaned ? { staleSingletons } : {}),
    };
  }

  async withBrowser(callback) {
    if (this.browserClose) await this.browserClose;
    this.browserStart ??= this.launchHeadless().catch((error) => {
      this.browserStart = null;
      throw error;
    });
    const session = await this.browserStart;
    this.browserUsers += 1;
    try {
      return await callback();
    } finally {
      this.browserUsers -= 1;
      if (this.browserUsers === 0) {
        if (session.spawned) {
          this.browserClose = this.closeActiveBrowser().finally(async () => {
            await stopSpawnedChild(session.child);
            this.browserClose = null;
            this.browserStart = null;
          });
          await this.browserClose;
        } else {
          this.browserStart = null;
        }
      }
    }
  }

  async evaluate(target, expression, timeout = 30000, userGesture = false, { wake = false } = {}) {
    const connection = await this.dependencies.connect(target.webSocketDebuggerUrl);
    try {
      if (wake) {
        // Unfreeze sleeping/background-frozen Edge tabs in-place (<5ms, without stealing focus).
        await connection.send("Page.setWebLifecycleState", { state: "active" }, Math.min(timeout, 1500)).catch(() => {});
        // Async timer probe catches still-frozen/hung event loops in ~2s instead of 15-60s
        // (sync Runtime.evaluate("1") still succeeds on frozen tabs whose async tasks hang).
        await connection.send("Runtime.evaluate", {
          expression: "new Promise((resolve) => setTimeout(() => resolve(1), 0))",
          awaitPromise: true,
          returnByValue: true,
        }, Math.min(timeout, 2000));
      }
      const result = await connection.send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture,
      }, timeout);
      if (result.exceptionDetails) {
        const description = result.exceptionDetails.exception?.description || result.exceptionDetails.text;
        throw new Error(description || "页面内执行失败");
      }
      return result.result?.value;
    } finally {
      connection.close();
    }
  }

  async createPage(url) {
    const version = await this.version();
    if (!version?.webSocketDebuggerUrl) throw new Error("无法连接专用 Edge；请检查本机调试端口或执行环境的沙箱限制");
    const connection = await this.dependencies.connect(version.webSocketDebuggerUrl);
    try { return (await connection.send("Target.createTarget", { url })).targetId; }
    finally { connection.close(); }
  }

  async focusLoginField(target, point) {
    const connection = await this.dependencies.connect(target.webSocketDebuggerUrl);
    try {
      await connection.send("Page.bringToFront");
      await connection.send("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 });
      await connection.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount: 1 });
    } finally { connection.close(); }
  }

  async closeActiveBrowser() {
    const version = await this.version();
    if (!version?.webSocketDebuggerUrl) return false;
    const connection = await this.dependencies.connect(version.webSocketDebuggerUrl);
    try {
      await connection.send("Browser.close", {}, 5000).catch(() => {});
    } finally {
      connection.close();
    }
    for (let index = 0; index < 20; index += 1) {
      if (!(await this.version())) return true;
      await this.dependencies.sleep(100);
    }
    return true;
  }
}
