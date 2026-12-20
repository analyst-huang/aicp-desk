import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cleanSessionEnv, parseSessionJson, runKeepalive } from '../scripts/aicp-keepalive.mjs';

test('parseSessionJson extracts JSON even when trailing human hints are appended', () => {
  const sample = `${JSON.stringify({ authenticated: false, authenticationCode: 'LOGIN_CREDENTIALS_REQUIRED', requiresUserAction: true })}\n已尝试选择 Edge 保存的资料，仍缺少用户名`;
  assert.deepEqual(parseSessionJson(sample), {
    authenticated: false,
    authenticationCode: 'LOGIN_CREDENTIALS_REQUIRED',
    requiresUserAction: true,
  });
  assert.equal(parseSessionJson('not json'), null);
});

test('cleanSessionEnv strips SSH_* variables and defaults AICP_TRANSPORT_URL', () => {
  const cleaned = cleanSessionEnv({
    HOME: '/home/test',
    SSH_CONNECTION: '1.2.3.4 1234 5.6.7.8 22',
    SSH_CLIENT: '1.2.3.4 1234 22',
    SSH_TTY: '/dev/pts/0',
    SSH_AUTH_SOCK: '/tmp/ssh.sock',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
  });
  assert.equal('SSH_CONNECTION' in cleaned, false);
  assert.equal('SSH_CLIENT' in cleaned, false);
  assert.equal('SSH_TTY' in cleaned, false);
  assert.equal('SSH_AUTH_SOCK' in cleaned, false);
  assert.equal(cleaned.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/run/user/1000/bus');
  assert.equal(cleaned.AICP_TRANSPORT_URL, 'https://ksp.console.ksyun.com/favicon.ico');
});

test('runKeepalive writes bounded jsonl heartbeats and manages needs-attention.json lifecycle', async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'aicp-keepalive-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  let clock = Date.parse('2026-12-21T01:00:00.000Z');
  const stepClock = () => { clock += 250; return clock; };
  const alertPath = path.join(stateDir, 'needs-attention.json');
  const logPath = path.join(stateDir, 'keepalive.jsonl');

  // 1. Healthy probe -> writes heartbeat, no alert
  const ok1 = await runKeepalive({
    stateDir,
    now: stepClock,
    maxEntries: 5,
    execAicp: async () => ({
      exitCode: 0,
      timedOut: false,
      stdout: JSON.stringify({ authenticated: true, browserRunning: true, username: 'alice' }),
    }),
  });
  assert.equal(ok1.ok, true);
  assert.equal(ok1.username, 'alice');
  assert.equal(ok1.consecutiveFailures, 0);
  await assert.rejects(access(alertPath), { code: 'ENOENT' });

  // 2. Two transient failures -> no alert yet (threshold=3)
  for (let i = 1; i <= 2; i += 1) {
    const transient = await runKeepalive({
      stateDir,
      now: stepClock,
      maxEntries: 5,
      failureAlertThreshold: 3,
      execAicp: async () => ({
        exitCode: 1,
        timedOut: false,
        stdout: JSON.stringify({ authenticated: false, browserRunning: true, authenticationCode: 'CONSOLE_UNRESPONSIVE', requiresUserAction: false }),
      }),
    });
    assert.equal(transient.ok, false);
    assert.equal(transient.consecutiveFailures, i);
    await assert.rejects(access(alertPath), { code: 'ENOENT' });
  }

  // 3. Third consecutive failure -> writes REPEATED_FAILURE alert
  const fail3 = await runKeepalive({
    stateDir,
    now: stepClock,
    maxEntries: 5,
    failureAlertThreshold: 3,
    execAicp: async () => ({
      exitCode: 1,
      timedOut: false,
      stdout: JSON.stringify({ authenticated: false, browserRunning: true, authenticationCode: 'CONSOLE_UNRESPONSIVE', requiresUserAction: false, authenticationError: 'console stuck' }),
    }),
  });
  assert.equal(fail3.consecutiveFailures, 3);
  const repeatedAlert = JSON.parse(await readFile(alertPath, 'utf8'));
  assert.equal(repeatedAlert.reason, 'REPEATED_FAILURE');
  assert.equal(repeatedAlert.authenticationCode, 'CONSOLE_UNRESPONSIVE');
  const firstDetectedAt = repeatedAlert.detectedAt;

  // 4. Interactive requirement escalates reason while preserving detectedAt
  await runKeepalive({
    stateDir,
    now: stepClock,
    maxEntries: 5,
    execAicp: async () => ({
      exitCode: 1,
      timedOut: false,
      stdout: `${JSON.stringify({ authenticated: false, browserRunning: true, authenticationCode: 'LOGIN_INTERACTION_REQUIRED', requiresUserAction: true, authenticationError: 'MFA required' })}\nMFA required`,
    }),
  });
  const mfaAlert = JSON.parse(await readFile(alertPath, 'utf8'));
  assert.equal(mfaAlert.reason, 'USER_ACTION_REQUIRED');
  assert.equal(mfaAlert.detectedAt, firstDetectedAt);
  assert.equal(mfaAlert.requiresUserAction, true);

  // 5. Recovery clears alert immediately and caps log length to maxEntries=5
  await runKeepalive({
    stateDir,
    now: stepClock,
    maxEntries: 5,
    execAicp: async () => ({
      exitCode: 0,
      timedOut: false,
      stdout: JSON.stringify({ authenticated: true, browserRunning: true, username: 'alice' }),
    }),
  });
  await runKeepalive({
    stateDir,
    now: stepClock,
    maxEntries: 5,
    execAicp: async () => ({
      exitCode: 0,
      timedOut: false,
      stdout: JSON.stringify({ authenticated: true, browserRunning: true, username: 'alice' }),
    }),
  });
  await assert.rejects(access(alertPath), { code: 'ENOENT' });
  const lines = (await readFile(logPath, 'utf8')).trim().split('\n');
  assert.equal(lines.length, 5);
  assert.equal(JSON.parse(lines.at(-1)).authenticated, true);
});
