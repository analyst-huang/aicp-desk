import { DEFAULT_CONSOLE_URL, isConsoleUrl } from '../console.mjs';

// Track only the tabs involved in this login attempt. A redirect alone is
// insufficient: readIdentity must confirm the cloud identity before returning it.
export class LoginConfirmation {
  constructor({ consoleUrl, selectConsoleTarget, readIdentity, createPage, now = Date.now }) {
    this.consoleUrl = isConsoleUrl(consoleUrl) ? consoleUrl : DEFAULT_CONSOLE_URL;
    this.selectConsoleTarget = selectConsoleTarget;
    this.readIdentity = readIdentity;
    this.createPage = createPage;
    this.now = now;
    this.submittedAt = null;
    this.unresponsivePages = new Set();
    this.confirmationId = null;
  }

  async poll(targets, loginTarget, { canVerify, submitted, skipped }) {
    if (submitted) this.submittedAt ??= this.now();
    const landedOnConsole = isConsoleUrl(loginTarget?.url);
    const candidates = this.confirmationId
      ? targets.filter(page => page.id === this.confirmationId)
      : targets.filter(page => !this.unresponsivePages.has(page.id));
    const callback = landedOnConsole && !this.unresponsivePages.has(loginTarget.id) ? loginTarget : null;
    // The new tab may redirect to Passport while the original callback is still navigating.
    const target = this.confirmationId
      ? this.selectConsoleTarget(candidates) ?? callback
      : callback ?? this.selectConsoleTarget(candidates);
    if (canVerify && target) {
      try {
        return { identity: await this.readIdentity(target), target };
      } catch (error) {
        if (error.code === 'CONSOLE_UNRESPONSIVE' && target.id !== this.confirmationId) this.unresponsivePages.add(target.id);
        else if (error.code !== 'AUTH_EXPIRED' && !/execution context|context.*destroyed|Cannot find context/i.test(error.message)) throw error;
      }
    }
    const genericCallback = loginTarget?.url.startsWith('https://console.ksyun.com/');
    // Passport can remain on the submitted form (or the optional Skip prompt)
    // after setting the session cookie. Give the normal redirect time to finish.
    const stalledAfterSubmit = this.submittedAt !== null && this.now() - this.submittedAt >= 5000;
    if (!this.confirmationId && (genericCallback || skipped || stalledAfterSubmit || submitted && (landedOnConsole || !loginTarget))) {
      this.confirmationId = await this.createPage(this.consoleUrl);
    }
    return null;
  }
}
