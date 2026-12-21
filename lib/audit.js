'use strict';

/**
 * Tamper-evident local audit log (~/.thinknagent/audit.log, mode 0600).
 *
 * Every entry is chained via SHA-256 over `prevHash + canonicalJson(entry)`
 * so any modification, deletion, or reordering of past entries is detectable
 * via `thinknagent audit --verify`.
 */

const crypto = require('crypto');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');

const AUDIT_DIR  = path.join(os.homedir(), '.thinknagent');
const AUDIT_FILE = path.join(AUDIT_DIR, 'audit.log');
const GENESIS_HASH = '0'.repeat(64);

let lastHashCache = null;

function ensureDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
}

function computeHash(prevHash, payload) {
  const raw = `${prevHash}\n${JSON.stringify(payload)}`;
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

function readLastHash(filePath = AUDIT_FILE) {
  if (filePath === AUDIT_FILE && lastHashCache) return lastHashCache;
  try {
    if (!fs.existsSync(filePath)) return GENESIS_HASH;
    const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
    if (!lines.length) return GENESIS_HASH;
    const last = JSON.parse(lines[lines.length - 1]);
    return typeof last.hash === 'string' && last.hash.length === 64 ? last.hash : GENESIS_HASH;
  } catch (_) {
    return GENESIS_HASH;
  }
}

function sanitizeDetails(details) {
  if (!details || typeof details !== 'object') return {};
  const REDACT_KEYS = /token|secret|password|key|signature|authorization|kubeconfig/i;
  const out = {};
  for (const [k, v] of Object.entries(details)) {
    if (REDACT_KEYS.test(k)) {
      out[k] = '[REDACTED]';
    } else if (typeof v === 'string' && v.length > 500) {
      out[k] = v.slice(0, 500) + '…';
    } else {
      out[k] = v;
    }
  }
  return out;
}

function log(event, outcome, details = {}, options = {}) {
  const filePath = options.filePath || AUDIT_FILE;
  try {
    ensureDir(filePath);
    const prevHash = readLastHash(filePath);
    const body = {
      ts: new Date().toISOString(),
      event: String(event),
      outcome: String(outcome),
      pid: process.pid,
      details: sanitizeDetails(details),
    };
    const hash = computeHash(prevHash, body);
    const record = { ...body, prevHash, hash };
    fs.appendFileSync(filePath, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 });
    if (filePath === AUDIT_FILE) lastHashCache = hash;
    return record;
  } catch (_) {
    return null;
  }
}

function readEntries(limit = 50, filePath = AUDIT_FILE) {
  try {
    if (!fs.existsSync(filePath)) return [];
    const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
    return lines.slice(-limit).map(line => {
      try { return JSON.parse(line); } catch (_) { return { raw: line, corrupt: true }; }
    });
  } catch (_) {
    return [];
  }
}

function verify(filePath = AUDIT_FILE) {
  if (!fs.existsSync(filePath)) {
    return { ok: true, count: 0, message: 'No audit log found yet.' };
  }
  const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
  let expectedPrev = GENESIS_HASH;
  for (let i = 0; i < lines.length; i++) {
    let record;
    try {
      record = JSON.parse(lines[i]);
    } catch (_) {
      return { ok: false, count: lines.length, failedAt: i + 1, reason: 'Invalid JSON' };
    }
    if (record.prevHash !== expectedPrev) {
      return { ok: false, count: lines.length, failedAt: i + 1, reason: 'prevHash mismatch (chain broken or line removed)' };
    }
    const { prevHash, hash, ...body } = record;
    const actualHash = computeHash(prevHash, body);
    if (actualHash !== hash) {
      return { ok: false, count: lines.length, failedAt: i + 1, reason: 'hash mismatch (entry tampered)' };
    }
    expectedPrev = hash;
  }
  return { ok: true, count: lines.length, headHash: expectedPrev };
}

function _resetCache() {
  lastHashCache = null;
}

module.exports = {
  AUDIT_FILE,
  GENESIS_HASH,
  log,
  readEntries,
  verify,
  _resetCache,
};
