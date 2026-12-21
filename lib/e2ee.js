'use strict';

const crypto = require("crypto");

/*
 End-to-End Encryption (AES-256-GCM) for ThinkNCollab Agent
 Matches browser-side WebCrypto implementation in e2ee-vault.js

 SECURITY FIX: Key derivation upgraded from SHA-256 (single pass, brute-forceable)
 to PBKDF2-SHA256 with 100,000 iterations. The old approach used a predictable seed
 derived from public roomId — an attacker who knows the roomId could derive the key.
*/

const PBKDF2_ITERATIONS = 100000;
const KEY_CACHE = new Map();
const MAX_KEY_CACHE = 64;
let warnedLegacySeed = false;

function deriveKeySync(roomId, secretSeed) {
  if (!secretSeed && process.env.THINKNAGENT_ALLOW_LEGACY_ROOM_E2EE !== '1') {
    if (!warnedLegacySeed) {
      warnedLegacySeed = true;
      console.warn('[thinknagent:security] E2EE blocked: missing dedicated secretSeed (configure e2eeSecret / THINKNAGENT_E2EE_SECRET).');
    }
    return null;
  }
  const seed = secretSeed || roomId;
  if (!seed) return null;
  if (!secretSeed && !warnedLegacySeed) {
    warnedLegacySeed = true;
    console.warn('[thinknagent:security] E2EE derived without secretSeed (legacy opt-in mode). Configure a dedicated E2EE secret for true zero-knowledge protection.');
  }
  const cacheKey = `${roomId || ''}:${seed}`;
  if (KEY_CACHE.has(cacheKey)) {
    return KEY_CACHE.get(cacheKey);
  }
  const salt = crypto.createHash('sha256').update(`tnc-e2ee-v2|${roomId || seed}`, 'utf8').digest();
  const key = crypto.pbkdf2Sync(String(seed), salt, PBKDF2_ITERATIONS, 32, 'sha256');
  if (KEY_CACHE.size >= MAX_KEY_CACHE) {
    const firstKey = KEY_CACHE.keys().next().value;
    KEY_CACHE.delete(firstKey);
  }
  KEY_CACHE.set(cacheKey, key);
  return key;
}

function encryptE2EE(payload, roomId, secretSeed) {
  if (!payload) return payload;
  const plaintext = typeof payload === 'object' ? JSON.stringify(payload) : String(payload);
  try {
    const key = deriveKeySync(roomId, secretSeed);
    if (!key) return null; // Fail closed: never transmit plaintext when encryption is requested
    const iv = crypto.randomBytes(12); // 12-byte random IV
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);

    const ciphertext = Buffer.concat([
      cipher.update(plaintext, "utf8"),
      cipher.final()
    ]);
    const tag = cipher.getAuthTag(); // 16-byte auth tag

    // Envelope: [12-byte IV] + [16-byte Tag] + [Ciphertext]
    const combined = Buffer.concat([iv, tag, ciphertext]);
    return "e2ee:" + combined.toString("base64");
  } catch (err) {
    return null; // Fail closed on encryption error
  }
}

function decryptE2EE(ciphertextEnvelope, roomId, secretSeed) {
  if (!ciphertextEnvelope || typeof ciphertextEnvelope !== 'string') return ciphertextEnvelope;
  if (!ciphertextEnvelope.startsWith('e2ee:')) return ciphertextEnvelope;

  try {
    const key = deriveKeySync(roomId, secretSeed);
    if (!key) return null;

    const b64 = ciphertextEnvelope.slice(5);
    const bytes = Buffer.from(b64, 'base64');
    if (bytes.length < 28) return null;

    const iv = bytes.slice(0, 12);
    const tag = bytes.slice(12, 28);
    const ciphertext = bytes.slice(28);

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);

    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final()
    ]);

    return decrypted.toString('utf8');
  } catch (err) {
    return null; // Fail closed: never return raw ciphertext envelope on decryption failure
  }
}

module.exports = { encryptE2EE, decryptE2EE, deriveKeySync };

