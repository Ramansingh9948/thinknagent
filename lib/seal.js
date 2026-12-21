/*
  lib/seal.js — values sealed to the servers that run them.

  Each server (thinknagent) has an X25519 key pair; only its public key leaves
  the machine. A sealed value is encrypted once with a fresh data key, and
  that data key is wrapped for every recipient (ephemeral X25519 → HKDF-SHA256
  → AES-256-GCM). The platform stores and forwards the envelope but cannot
  open it. The context (room and name) is bound into the encryption, so an
  envelope cannot be replayed under another name.

    tnc-sealed:v1:<base64url JSON { e: ephemeral public key, n: nonce, c: ciphertext+tag,
                                    r: { recipientId: wrapped data key } }>

  The same file is src/core/crypto/seal.js in thinknsh; keep the two identical.
*/

'use strict';

const crypto = require('crypto');

const PREFIX = 'tnc-sealed:v1:';
const b64u = b => Buffer.from(b).toString('base64url');
const unb64u = s => Buffer.from(String(s), 'base64url');

function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  return { publicKey: publicKey.export({ format: 'jwk' }).x, privateKey: privateKey.export({ format: 'jwk' }).d };
}

const isPublicKey = k => typeof k === 'string' && /^[A-Za-z0-9_-]{43}$/.test(k);
const pubObj = x => crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x }, format: 'jwk' });
const privObj = (d, x) => crypto.createPrivateKey({ key: { kty: 'OKP', crv: 'X25519', d, x }, format: 'jwk' });

function publicFromPrivate(d) {
  // the JWK import needs x; derive it from d through a raw PKCS#8 import
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), unb64u(d)]);
  return crypto.createPublicKey(crypto.createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' })).export({ format: 'jwk' }).x;
}

// Short form of a public key for people to compare: 4 groups of 4 hex characters.
function fingerprint(publicKey) {
  return crypto.createHash('sha256').update(unb64u(publicKey)).digest('hex').slice(0, 16).match(/.{4}/g).join('-');
}

function kek(shared, ephPub, recipientPub, id) {
  return Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.concat([unb64u(ephPub), unb64u(recipientPub)]), Buffer.from(`tnc-seal-v1|${id}`), 32));
}

function gcm(key, iv, aad, data) {
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  return Buffer.concat([c.update(data), c.final(), c.getAuthTag()]);
}

function ungcm(key, iv, aad, data) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(data.subarray(data.length - 16));
  return Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]);
}

/*
  recipients: [{ id, publicKey }]; context: a string both sides know (e.g.
  "room/<roomId>/secret/<name>"). Returns the envelope string.
*/
function seal(plaintext, recipients, context) {
  if (!recipients.length) throw new Error('nobody to seal for');
  const eph = crypto.generateKeyPairSync('x25519');
  const ephPub = eph.publicKey.export({ format: 'jwk' }).x;
  const dataKey = crypto.randomBytes(32);
  const nonce = crypto.randomBytes(12);
  const r = {};
  for (const { id, publicKey } of recipients) {
    if (!isPublicKey(publicKey)) throw new Error(`recipient ${id} has no valid key`);
    const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: pubObj(publicKey) });
    const iv = crypto.randomBytes(12);
    r[id] = b64u(Buffer.concat([iv, gcm(kek(shared, ephPub, publicKey, id), iv, `${context}|${id}`, dataKey)]));
  }
  const body = { e: ephPub, n: b64u(nonce), c: b64u(gcm(dataKey, nonce, context, Buffer.from(String(plaintext), 'utf8'))), r };
  return PREFIX + b64u(JSON.stringify(body));
}

const isSealed = v => typeof v === 'string' && v.startsWith(PREFIX);

function parse(envelope) {
  if (!isSealed(envelope)) throw new Error('not a sealed value');
  const body = JSON.parse(unb64u(envelope.slice(PREFIX.length)).toString('utf8'));
  if (!isPublicKey(body.e) || typeof body.n !== 'string' || typeof body.c !== 'string' || !body.r || typeof body.r !== 'object') throw new Error('malformed sealed value');
  return body;
}

const recipientsOf = envelope => Object.keys(parse(envelope).r);

// me: { id, privateKey, publicKey? }. Throws when the value was not sealed for me or was changed.
function open(envelope, me, context) {
  const body = parse(envelope);
  const wrapped = body.r[me.id];
  if (!wrapped) throw new Error('not sealed for this server');
  const myPub = me.publicKey || publicFromPrivate(me.privateKey);
  const shared = crypto.diffieHellman({ privateKey: privObj(me.privateKey, myPub), publicKey: pubObj(body.e) });
  const w = unb64u(wrapped);
  const dataKey = ungcm(kek(shared, body.e, myPub, me.id), w.subarray(0, 12), `${context}|${me.id}`, w.subarray(12));
  return ungcm(dataKey, unb64u(body.n), context, unb64u(body.c)).toString('utf8');
}

module.exports = { generateKeyPair, seal, open, isSealed, recipientsOf, fingerprint, isPublicKey, publicFromPrivate, PREFIX };
