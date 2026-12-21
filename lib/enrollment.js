'use strict';

/**
 * Zero-trust enrollment helper.
 *
 * Generates a persistent X25519 key pair for this agent (~/.thinknagent/agent-key.json,
 * mode 0600). Only the public key leaves the machine so the ThinkNCollab server can
 * seal the approved `agentToken` specifically to this agent via lib/seal.js.
 */

const fs   = require('fs');
const os   = require('os');
const path = require('path');
const seal = require('./seal');

const KEY_FILE = path.join(os.homedir(), '.thinknagent', 'agent-key.json');

function ensureKeyPair(filePath = KEY_FILE) {
  try {
    if (fs.existsSync(filePath)) {
      const k = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (seal.isPublicKey(k.publicKey) && k.privateKey && seal.publicFromPrivate(k.privateKey) === k.publicKey) {
        return k;
      }
    }
  } catch (_) {}

  const pair = seal.generateKeyPair();
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, JSON.stringify(pair, null, 2), { mode: 0o600 });
  try { fs.chmodSync(filePath, 0o600); } catch (_) {}
  return pair;
}

function getPublicKey(filePath = KEY_FILE) {
  return ensureKeyPair(filePath).publicKey;
}

function tokenContext(agentId) {
  return `agent/${String(agentId || '')}/token`;
}

/**
 * Opens a sealed agentToken envelope sent by the control plane during approval.
 * Falls back to legacy plaintext token only if no sealedToken is present.
 */
function resolveApprovedToken({ agentId, sealedToken, token, agentToken }, keyPair = null) {
  if (sealedToken && seal.isSealed(sealedToken)) {
    const kp = keyPair || ensureKeyPair();
    const opened = seal.open(
      sealedToken,
      { id: String(agentId), privateKey: kp.privateKey, publicKey: kp.publicKey },
      tokenContext(agentId)
    );
    return { token: opened, sealed: true };
  }
  const plain = agentToken || token || null;
  if (plain && process.env.THINKNAGENT_ALLOW_LEGACY_PLAIN_TOKEN === '1') {
    return { token: plain, sealed: false };
  }
  if (plain) {
    throw new Error('Rejected unsealed plaintext approval token (set THINKNAGENT_ALLOW_LEGACY_PLAIN_TOKEN=1 only for legacy control planes).');
  }
  return { token: null, sealed: false };
}

module.exports = {
  KEY_FILE,
  ensureKeyPair,
  getPublicKey,
  tokenContext,
  resolveApprovedToken,
};
