#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultHome, readJson, writeJsonAtomic } from '../lib/paths.mjs';

export const DEFAULT_TRANSPORT_URL = 'https://ksp.console.ksyun.com/favicon.ico';
const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_FAILURE_ALERT_THRESHOLD = 3;
const DEFAULT_TIMEOUT_MS = 120_000;

export function cleanSessionEnv(env = process.env) {
  const next = { ...env };
  for (const key of ['SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY', 'SSH_AUTH_SOCK']) {
    delete next[key];
  }
  if (!next.AICP_TRANSPORT_URL) {
    next.AICP_TRANSPORT_URL = DEFAULT_TRANSPORT_URL;
  }
  return next;
}

export function parseSessionJson(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { /* Fall through to leading JSON object extraction (aicp prints a human hint after JSON on errors). */ }
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(text.slice(start, i + 1));
          return parsed && typeof parsed === 'object' ? parsed : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function defaultExecAicp(aicpBin, args, { env, timeoutMs }) {
  return new Promise((resolve) => {
    execFile(aicpBin, args, { env, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (!error) return resolve({ exitCode: 0, stdout: String(stdout ?? ''), timedOut: false });
      const timedOut = Boolean(error.killed && error.signal);
      const exitCode = typeof error.code === 'number' ? error.code : 1;
      resolve({ exitCode, stdout: String(stdout ?? ''), timedOut });
    });
  });
}

async function readRecentEntries(logPath) {
  try {
    const raw = await readFile(logPath, 'utf8');
    return raw.split('\n').map(line => line.trim()).filter(Boolean);
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

function countTrailingFailures(lines) {
  let count = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const item = JSON.parse(lines[i]);
      if (item && item.authenticated === true) break;
      count += 1;
    } catch {
      break;
    }
  }
  return count;
}

async function writeLinesAtomic(filePath, lines) {
  const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temp, `${lines.join('\n')}\n`, 'utf8');
  await rename(temp, filePath);
}

/**
 * Execute one unattended AICP session keepalive probe, append a non-secret JSONL heartbeat,
 * and manage `needs-attention.json` whenever user action or repeated failure occurs.
 */
export async function runKeepalive({
  aicpBin = process.env.AICP_BIN || path.join(os.homedir(), '.local', 'bin', 'aicp'),
  stateDir = defaultHome(),
  env = process.env,
  now = Date.now,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxEntries = DEFAULT_MAX_ENTRIES,
  failureAlertThreshold = DEFAULT_FAILURE_ALERT_THRESHOLD,
  execAicp = defaultExecAicp,
} = {}) {
  await mkdir(stateDir, { recursive: true });
  const logPath = path.join(stateDir, 'keepalive.jsonl');
  const alertPath = path.join(stateDir, 'needs-attention.json');

  const startedAt = now();
  const result = await execAicp(aicpBin, ['session'], { env: cleanSessionEnv(env), timeoutMs });
  const finishedAt = now();
  const elapsedMs = Math.max(0, finishedAt - startedAt);
  const payload = parseSessionJson(result.stdout);

  const authenticated = Boolean(payload?.authenticated === true);
  const browserRunning = typeof payload?.browserRunning === 'boolean' ? payload.browserRunning : null;
  const requiresUserAction = Boolean(payload?.requiresUserAction === true);
  const authenticationCode = typeof payload?.authenticationCode === 'string'
    ? payload.authenticationCode
    : (result.timedOut ? 'KEEPALIVE_TIMEOUT' : (authenticated ? null : 'KEEPALIVE_ERROR'));
  const username = typeof payload?.username === 'string' ? payload.username : null;
  const authenticationError = typeof payload?.authenticationError === 'string'
    ? payload.authenticationError.slice(0, 300)
    : (result.timedOut ? `aicp session timed out after ${timeoutMs}ms` : null);

  const priorLines = await readRecentEntries(logPath);
  const consecutiveFailures = authenticated ? 0 : countTrailingFailures(priorLines) + 1;

  const entry = {
    ts: new Date(finishedAt).toISOString(),
    ok: authenticated,
    authenticated,
    browserRunning,
    authenticationCode,
    requiresUserAction,
    username,
    elapsedMs,
    exitCode: result.exitCode,
    consecutiveFailures,
  };

  const nextLines = [...priorLines, JSON.stringify(entry)].slice(-Math.max(1, maxEntries));
  await writeLinesAtomic(logPath, nextLines);

  if (authenticated) {
    await rm(alertPath, { force: true });
  } else if (requiresUserAction || consecutiveFailures >= failureAlertThreshold) {
    const existing = await readJson(alertPath, null);
    const reason = requiresUserAction ? 'USER_ACTION_REQUIRED' : 'REPEATED_FAILURE';
    await writeJsonAtomic(alertPath, {
      detectedAt: typeof existing?.detectedAt === 'string' ? existing.detectedAt : entry.ts,
      updatedAt: entry.ts,
      reason,
      authenticationCode,
      requiresUserAction,
      consecutiveFailures,
      message: authenticationError || 'AICP session requires attention',
      action: requiresUserAction
        ? 'Check the dedicated Edge window or run `aicp login --yes` to complete interactive sign-in/verification.'
        : 'Check `aicp session` and `keepalive.jsonl` in the AICP state directory.',
    });
  }

  return entry;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const entry = await runKeepalive();
  process.stdout.write(`${JSON.stringify(entry)}\n`);
  process.exitCode = entry.ok ? 0 : 1;
}
