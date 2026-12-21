import path from 'node:path';
import { rm } from 'node:fs/promises';
import { exists, readJson, updateJsonAtomic } from '../paths.mjs';
import { LoginError, expiredSession, isPassportUrl, loginPageStep } from '../login.mjs';
import { reclaimRecoveryLock } from '../recovery-lock.mjs';
import { CONSOLE_ORIGINS } from '../console.mjs';
import { LoginConfirmation } from './login-confirmation.mjs';

/** Owns identity, login recovery and diagnostic state; browser access is an explicit runtime port. */
export class SessionAuthentication {
  /** @param {{config: import('../contracts.mjs').AppConfig, paths: ReturnType<typeof import('../paths.mjs').appPaths>,
   * dependencies: Pick<import('../browser.mjs').BrowserDependencies, 'now'|'sleep'|'connect'|'withRecoveryLock'|'readSavedParentAccount'>,
   * runtime: Pick<import('./runtime.mjs').BrowserRuntime, 'withBrowser'|'waitForConsoleTarget'|'selectConsoleTarget'|'preferConsoleTarget'|'repairConsoleTarget'|'evaluate'|'closeActiveBrowser'|'createPage'|'closeTarget'|'focusLoginField'|'targets'|'version'|'startInteractive'>}} dependencies */
  constructor({ config, paths, dependencies, runtime }) {
    this.config = config; this.paths = paths; this.dependencies = dependencies; this.runtime = runtime;
    this.authStatePath = path.join(paths.home, 'login-state.json');
    this.authGeneration = 0;
    this.loginRecovery = null;
  }

  async launchLogin(options = {}) {
    await this.enableAutoLogin();
    const browser = await this.runtime.startInteractive({ ...options, url: await this.loginUrl() });
    return { ...browser, ...(await this.status()) };
  }

  async waitForAicpTarget(timeout = 25000) {
    const startedAt = this.dependencies.now();
    while (this.dependencies.now() - startedAt < timeout) {
      const targets = await this.runtime.targets();
      const passport = targets.find((item) => item.type === "page" && isPassportUrl(item.url));
      const target = this.runtime.selectConsoleTarget(targets);
      if (passport && target) {
        await this.fetchCurrentUser(target);
        return target;
      }
      if (passport) throw expiredSession();
      if (target) return target;
      await this.dependencies.sleep(250);
    }
    throw new LoginError("CONSOLE_NOT_FOUND", "未找到星流平台页面，可运行 aicp login --auto 恢复页面");
  }

  async fetchCurrentUser(target) {
    let result;
    try { result = await this.runtime.evaluate(target, `
      (async () => {
        const response = await fetch("https://console.ksyun.com/i/console/framework/get_user_brief", {
          credentials: "include",
          signal: globalThis.AbortSignal?.timeout?.(10000)
        });
        let payload = null;
        try {
          payload = await response.json();
        } catch {}
        const iam = payload?.data?.iam_user;
        const accountType = payload?.data?.type ?? null;
        const username = accountType === "iam"
          ? iam?.username
          : (iam?.user?.username ?? iam?.username);
        const userId = accountType === "iam"
          ? iam?.id
          : (iam?.user?.id ?? iam?.id);
        return {
          status: response.status,
          ok: response.ok,
          authenticated: response.ok && payload?.errno === 10000 && Boolean(iam) && Boolean(username) && userId !== null && userId !== undefined,
          accountType,
          username: username ?? null,
          userId: userId === null || userId === undefined ? null : String(userId)
        };
      })()
    `, 15000); }
    catch (error) {
      if (/^Runtime\.evaluate 执行超时$|TimeoutError|signal timed out/i.test(error.message)) {
        const failure = new LoginError('CONSOLE_UNRESPONSIVE', '平台页面无响应，请重新连接；已保留登录资料');
        failure.consoleTarget = target;
        throw failure;
      }
      throw error;
    }
    if (!result) throw new Error("无法读取平台用户接口响应");
    if (result.status >= 500) throw new Error(`平台用户接口暂不可用（HTTP ${result.status}）`);
    if (result.status === 403) throw new Error("平台用户接口拒绝访问（HTTP 403），请检查权限或网络策略");
    if (!result.authenticated) throw expiredSession();
    return {
      accountType: result.accountType,
      username: result.username,
      userId: result.userId,
    };
  }

  async currentUser({ autoLogin = true } = {}) {
    return this.runtime.withBrowser(async () => {
      const identity = await this.withAuthentication(
        async () => this.fetchCurrentUser(await this.runtime.waitForConsoleTarget()), { autoLogin });
      await this.rememberIdentity(identity);
      return identity;
    });
  }

  async loginState() {
    return readJson(this.authStatePath, {});
  }

  async updateLoginState(patch) {
    await updateJsonAtomic(this.authStatePath, (state) => ({ ...state, ...patch }));
  }

  async rememberIdentity(identity) {
    const state = await this.loginState();
    if (JSON.stringify(state.identity) !== JSON.stringify(identity) || state.failure) {
      await this.updateLoginState({ identity, failure: null, ...(state.identity && state.identity.userId !== identity.userId ? { accountId: null } : {}) });
    }
  }

  async enableAutoLogin() {
    await this.updateLoginState({ disabled: false, failure: null });
  }

  async loginUrl(resolvedAccountId = "") {
    const state = await this.loginState();
    const isIam = state.identity?.accountType === "iam";
    const url = new URL(isIam
      ? "https://passport.ksyun.com/iam-login.html" : "https://passport.ksyun.com/login.html");
    url.searchParams.set("callback", this.config.consoleUrl);
    const accountId = resolvedAccountId || state.accountId
      || (isIam ? await this.dependencies.readSavedParentAccount(this.paths.browserProfile) : "");
    if (accountId) url.searchParams.set("account_id", accountId);
    return url.href;
  }

  async withAuthentication(callback, { autoLogin = true } = {}) {
    const generation = this.authGeneration;
    let failure;
    try { return await callback(); }
    catch (error) { failure = error; }
    if (autoLogin && failure.code === 'CONSOLE_UNRESPONSIVE') {
      try {
        const page = await this.runtime.repairConsoleTarget(failure.consoleTarget);
        await this.verifyRecoveredIdentity(await this.fetchCurrentUser(page));
        return await callback();
      } catch (error) { failure = error; }
    }
    if (!autoLogin || !["AUTH_EXPIRED", "CONSOLE_NOT_FOUND"].includes(failure.code)) throw failure;
    await this.recoverLogin(generation);
    return callback();
  }

  async recoverLogin(generation = this.authGeneration, { force = false } = {}) {
    if (generation !== this.authGeneration) return;
    this.loginRecovery ??= this.withLoginLock(async () => {
      // Another process or the user may have restored the shared Edge meanwhile.
      const target = this.runtime.selectConsoleTarget(await this.runtime.targets());
      if (target && !force) {
        try {
          const identity = await this.fetchCurrentUser(target);
          await this.verifyRecoveredIdentity(identity);
          return identity;
        } catch (error) {
          if (error.code === 'CONSOLE_UNRESPONSIVE') {
            const page = await this.runtime.repairConsoleTarget(error.consoleTarget);
            return this.verifyRecoveredIdentity(await this.fetchCurrentUser(page));
          }
          if (error.code !== "AUTH_EXPIRED") throw error;
        }
      }
      const state = await this.loginState();
      if (state.disabled) throw new LoginError("AUTO_LOGIN_DISABLED", "会话已主动清除；运行 aicp login --auto 可重新启用自动登录", true);
      if (state.failure && this.dependencies.now() - state.failure.at < 60000) {
        throw new LoginError(state.failure.code, state.failure.message, state.failure.requiresUserAction);
      }
      await this.recoveryProgress({ startedAt: new Date(this.dependencies.now()).toISOString(), outcome: "running", stage: "opening_login", code: null, field: null });
      try {
        const identity = await this.performLoginRecovery(state, { force });
        await this.recoveryProgress({ outcome: "succeeded", stage: "identity_verified", code: null });
        return identity;
      }
      catch (error) {
        await this.recoveryProgress({ outcome: "failed", code: error.code || "BROWSER_OR_NETWORK_ERROR" });
        if (error instanceof LoginError) {
          await this.updateLoginState({ failure: { at: this.dependencies.now(), code: error.code, message: error.message, requiresUserAction: error.requiresUserAction } });
        }
        throw error;
      }
    }).then((identity) => { this.authGeneration += 1; return identity; }).finally(() => { this.loginRecovery = null; });
    return this.loginRecovery;
  }

  async withLoginLock(callback) {
    return this.dependencies.withRecoveryLock(`${this.authStatePath}.lock`, callback);
  }

  async recoveryProgress(patch) {
    const file = `${this.authStatePath}.recovery.json`;
    await updateJsonAtomic(file, (state) => ({ ...state, ...patch, updatedAt: new Date(this.dependencies.now()).toISOString() }));
  }

  async verifyRecoveredIdentity(identity) {
    const previous = (await this.loginState()).identity;
    if (previous && (previous.userId !== identity.userId || previous.accountType !== identity.accountType)) {
      throw new LoginError("LOGIN_ACCOUNT_CHANGED", "恢复登录后的账号与之前不同，已停止原操作；请确认账号后重新执行任务", true);
    }
    await this.rememberIdentity(identity);
    return identity;
  }

  async performLoginRecovery(state, { timeout = 35000, interval = 350, force = false } = {}) {
    const accountId = state.accountId || await this.dependencies.readSavedParentAccount(this.paths.browserProfile);
    const url = await this.loginUrl(accountId);
    let target = (await this.runtime.targets()).find((item) => item.type === "page" && isPassportUrl(item.url) &&
      (state.identity?.accountType !== "iam" || new URL(item.url).pathname === "/iam-login.html"));
    const createdPassportIds = new Set();
    const createdConsoleIds = new Set();
    let targetId = target?.id;
    if (!targetId) {
      targetId = await this.runtime.createPage(url);
      createdPassportIds.add(targetId);
    }
    let replacedStalePage = false;
    let submitted = false;
    let skipped = false;
    const focusedFields = new Map();
    const confirmation = new LoginConfirmation({
      consoleUrl: this.config.consoleUrl,
      selectConsoleTarget: pages => this.runtime.selectConsoleTarget(pages),
      readIdentity: page => this.fetchCurrentUser(page),
      createPage: async (pageUrl) => {
        const id = await this.runtime.createPage(pageUrl);
        createdConsoleIds.add(id);
        return id;
      },
      now: this.dependencies.now,
    });
    let lastState = "loading";
    const started = this.dependencies.now();
    while (this.dependencies.now() - started < timeout) {
      const targets = await this.runtime.targets();
      target = targets.find((item) => item.id === targetId);
      const confirmed = await confirmation.poll(targets, target, {
        canVerify: !force || (submitted || skipped) && !isPassportUrl(target?.url),
        submitted, skipped,
      });
      if (confirmed) {
        const identity = await this.verifyRecoveredIdentity(confirmed.identity);
        await this.runtime.preferConsoleTarget(confirmed.target.id);
        for (const staleId of new Set([...createdPassportIds, ...createdConsoleIds])) {
          if (staleId !== confirmed.target.id) {
            await this.runtime.closeTarget?.(staleId).catch(() => {});
          }
        }
        return identity;
      }
      if (target?.webSocketDebuggerUrl && isPassportUrl(target.url)) {
        let result;
        try {
          result = await this.runtime.evaluate(target, `(${loginPageStep.toString()})(${JSON.stringify({ submitted, skipped, accountId, expectedUsername: state.identity?.username || "" })})`, 5000, true);
        } catch (error) {
          if (!/execution context|context.*destroyed|Cannot find context/i.test(error.message)) throw error;
        }
        if (result) {
          if (lastState !== result.state) await this.recoveryProgress({ stage: result.state });
          lastState = result.state;
          if (result.state === "stale_submission") {
            if (replacedStalePage) throw new LoginError("LOGIN_FAILED", "登录页保留了旧提交状态，请检查专用 Edge 中的提示", true);
            const staleId = targetId;
            targetId = await this.runtime.createPage(url);
            createdPassportIds.add(targetId);
            if (staleId && createdPassportIds.has(staleId)) {
              await this.runtime.closeTarget?.(staleId).catch(() => {});
              createdPassportIds.delete(staleId);
            }
            replacedStalePage = true;
            continue;
          }
          if (result.state === "submitted") {
            submitted = true;
            if (result.accountId) await this.updateLoginState({ accountId: result.accountId });
          }
          if (result.state === "skipped") skipped = true;
          if (result.state === "credentials_missing" && result.focus) {
            const now = this.dependencies.now();
            const prior = focusedFields.get(result.field);
            const shouldFocus = !prior || (prior.count < 2 && now - prior.at >= 2000);
            if (shouldFocus) {
              await this.recoveryProgress({ stage: "selecting_saved_info", field: result.field });
              await this.runtime.focusLoginField(target, result.focus, {
                selectSuggestion: result.field !== "password",
              });
              focusedFields.set(result.field, { count: (prior?.count ?? 0) + 1, at: now });
            }
          }
          if (result.state === "account_selection_required") throw new LoginError("LOGIN_ACCOUNT_SELECTION_REQUIRED", "Edge 自动填充的账号与之前使用的账号不同，请在专用 Edge 中选择正确的登录资料", true);
          if (result.state === "verification_required") throw new LoginError("LOGIN_VERIFICATION_REQUIRED", "金山云当前要求验证码或身份验证，且未提供可用的跳过入口；请在专用 Edge 中完成此步骤", true);
          if (result.state === "login_failed") throw new LoginError("LOGIN_FAILED", "金山云登录表单报告错误，已停止自动提交；请检查专用 Edge 中的提示", true);
          if (result.state === "credentials_missing" && this.dependencies.now() - started > 8000) {
            const labels = { account_id: "IAM 主账号", username: "用户名", password: "密码" };
            const missing = (result.missingFields || []).map((field) => labels[field]).filter(Boolean).join("、") || "登录资料";
            throw new LoginError("LOGIN_CREDENTIALS_REQUIRED", `已尝试选择 Edge 保存的资料，仍缺少${missing}；请检查专用 Edge 中的 Saved info 或保存的登录资料`, true);
          }
        }
      }
      await this.dependencies.sleep(interval);
    }
    throw new LoginError("LOGIN_INTERACTION_REQUIRED", `自动登录未完成（${lastState}）；请检查专用 Edge 是否需要选择账号、验证码或其他交互`, true);
  }

  async autoLogin() {
    await this.enableAutoLogin();
    return this.status();
  }

  async status({ autoLogin = true } = {}) {
    const lockStatus = await reclaimRecoveryLock(`${this.authStatePath}.lock`);
    if (lockStatus.reclaimed) {
      const previous = await readJson(`${this.authStatePath}.recovery.json`, {});
      if (previous.outcome === "running") await this.recoveryProgress({ outcome: "interrupted", code: "RECOVERY_PROCESS_EXITED" });
    }
    const browserRunning = Boolean(await this.runtime.version());
    const profileExists = await exists(this.paths.browserProfile);
    let identity = null;
    let authenticationError = null;
    let authenticationCode = profileExists ? null : "LOGIN_REQUIRED";
    let requiresUserAction = !profileExists;
    if (profileExists) {
      try {
        identity = await this.currentUser({ autoLogin });
      } catch (error) {
        authenticationError = error.message;
        authenticationCode = error.code || "BROWSER_OR_NETWORK_ERROR";
        requiresUserAction = Boolean(error.requiresUserAction);
      }
    }
    return {
      browserRunning,
      profileExists,
      authenticated: Boolean(identity),
      authenticationCode,
      requiresUserAction,
      lastRecovery: await readJson(`${this.authStatePath}.recovery.json`, null),
      username: identity?.username ?? null,
      userId: identity?.userId ?? null,
      accountType: identity?.accountType ?? null,
      ...(authenticationError ? { authenticationError } : {}),
      debugPort: this.config.debugPort,
      profilePath: this.paths.browserProfile,
    };
  }

  async clearSession() {
    await this.updateLoginState({ disabled: true, failure: null });
    if (!(await exists(this.paths.browserProfile))) {
      return { sessionCleared: true, profileKept: false, savedPasswordsKept: false };
    }

    await this.runtime.withBrowser(async () => {
      let target;
      for (let index = 0; index < 40; index += 1) {
        target = (await this.runtime.targets()).find((item) => item.type === "page" && item.webSocketDebuggerUrl);
        if (target) break;
        await this.dependencies.sleep(125);
      }
      if (!target) throw new Error("未找到可用于清除会话的 Edge 页面");

      const connection = await this.dependencies.connect(target.webSocketDebuggerUrl);
      try {
        await connection.send("Network.clearBrowserCookies");
        for (const origin of [...CONSOLE_ORIGINS, "https://passport.ksyun.com"]) {
          await connection.send("Storage.clearDataForOrigin", {
            origin,
            storageTypes: "local_storage,indexeddb,cache_storage,service_workers",
          }).catch(() => {});
        }
      } finally {
        connection.close();
      }
    });
    return { sessionCleared: true, profileKept: true, savedPasswordsKept: true };
  }

  async forgetLogin() {
    await this.runtime.closeActiveBrowser();
    await rm(this.paths.browserProfile, { recursive: true, force: true });
    await rm(this.paths.edgeConfig, { recursive: true, force: true });
    await rm(this.paths.remoteUiProfile, { force: true });
    await rm(this.authStatePath, { force: true });
    await rm(`${this.authStatePath}.recovery.json`, { force: true });
    return { sessionCleared: true, profileKept: false, savedPasswordsKept: false, forgotten: true };
  }

  async logout({ forget = false } = {}) {
    return forget ? this.forgetLogin() : this.clearSession();
  }
}
