'use strict';

/**
 * Mesh — encrypted, authenticated connections between the nodes of a cluster.
 *
 * Every node has an X25519 key pair (node-key.json in the state dir, 0600);
 * the control plane shares only the public keys. Pod traffic that crosses
 * nodes (service proxy, ingress to a pod elsewhere) goes over TLS 1.2 with
 * ECDHE-PSK-CHACHA20-POLY1305: the pre-shared key of a pair of nodes is
 * HKDF(X25519(mine, theirs)), so only those two nodes can complete the
 * handshake (mutual authentication, no certificates), and ECDHE gives each
 * connection its own keys (forward secrecy).
 *
 *   node A  ──TLS-PSK──▶  node B :7947   first line: {"port":<published port>}
 *                         B forwards to 127.0.0.1:<port>, only to ports its own pods publish
 *
 * The same key opens secrets sealed to this node (lib/seal.js).
 */

const crypto = require('crypto');
const fs     = require('fs');
const net    = require('net');
const path   = require('path');
const tls    = require('tls');
const seal   = require('../seal');

const DEFAULT_PORT = 7947;
const TLS_OPTS = { ciphers: 'ECDHE-PSK-CHACHA20-POLY1305', minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' };
const HEADER_MAX = 256;

const fp = publicKey => seal.fingerprint(publicKey).replace(/-/g, '');

// This node's key pair, made on first use.
function loadNodeKey(stateDir) {
  const file = path.join(stateDir, 'node-key.json');
  try {
    const k = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (seal.isPublicKey(k.publicKey) && k.privateKey && seal.publicFromPrivate(k.privateKey) === k.publicKey) return k;
  } catch (_) {}
  const k = seal.generateKeyPair();
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(k), { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch (_) {}
  return k;
}

function pairKey(mine, theirPublicKey) {
  const priv = crypto.createPrivateKey({ key: { kty: 'OKP', crv: 'X25519', d: mine.privateKey, x: mine.publicKey }, format: 'jwk' });
  const pub = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: theirPublicKey }, format: 'jwk' });
  const shared = crypto.diffieHellman({ privateKey: priv, publicKey: pub });
  const info = [mine.publicKey, theirPublicKey].sort().join('|');
  return Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.from('tnc-mesh-v1'), Buffer.from(info), 32));
}

class Mesh {
  constructor({ key, port = DEFAULT_PORT, bind = '0.0.0.0', log = console.log }) {
    this.key = key;
    this.port = port;
    this.bind = bind;
    this.log = log;
    this.id = fp(key.publicKey);
    this.peers = new Map();        // agentId → { address, publicKey, port, id }
    this.byId = new Map();         // fingerprint → peer
    this.psk = new Map();          // fingerprint → pre-shared key
    this.selfAgentId = null;
    this.known = false;            // the control plane has sent a node list (older ones do not)
    this.allowed = new Set();      // published ports of this node's pods
    this.server = null;
    this.warned = new Set();
  }

  status() { return { key: this.key.publicKey, port: this.port }; }

  // nodes: [{ agentId, address, mesh: { key, port } }] from the control plane
  setNodes(nodes) {
    if (!Array.isArray(nodes)) return;
    this.known = true;
    this.peers.clear();
    this.byId.clear();
    for (const n of nodes) {
      const k = n.mesh?.key;
      if (!seal.isPublicKey(k)) { this.peers.set(String(n.agentId), { address: n.address, publicKey: null }); continue; }
      if (k === this.key.publicKey) { this.selfAgentId = String(n.agentId); continue; }
      const peer = { address: n.address, publicKey: k, port: Number(n.mesh.port) || DEFAULT_PORT, id: fp(k) };
      this.peers.set(String(n.agentId), peer);
      this.byId.set(peer.id, peer);
      if (!this.psk.has(peer.id)) this.psk.set(peer.id, pairKey(this.key, k));
    }
  }

  isSelf(agentId) { return this.selfAgentId !== null && String(agentId) === this.selfAgentId; }

  setAllowedPorts(ports) { this.allowed = new Set([...ports].map(Number)); }

  listen() {
    if (this.server) return Promise.resolve();
    this.server = tls.createServer({
      ...TLS_OPTS,
      pskCallback: (socket, identity) => this.psk.get(String(identity)) || null,
    }, socket => this._accept(socket));
    this.server.on('tlsClientError', () => {});
    return new Promise(resolve => {
      this.server.once('error', err => { this.log(`[mesh] cannot listen on ${this.port}: ${err.message}`); resolve(); });
      this.server.listen(this.port, this.bind, () => { this.log(`[mesh] listening on ${this.bind}:${this.port}`); resolve(); });
    });
  }

  _accept(socket) {
    let buf = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.setTimeout(10000, () => socket.destroy());     // until the header arrives
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      const nl = buf.indexOf(10);
      if (nl === -1) { if (buf.length > HEADER_MAX) socket.destroy(); return; }
      socket.off('data', onData);
      socket.setTimeout(0);
      socket.pause();
      let port;
      try { port = Number(JSON.parse(buf.subarray(0, nl).toString('utf8')).port); } catch (_) { return socket.destroy(); }
      if (!this.allowed.has(port)) return socket.destroy();
      const rest = buf.subarray(nl + 1);
      const up = net.connect(port, '127.0.0.1', () => {
        if (rest.length) up.write(rest);
        socket.pipe(up).pipe(socket);
        socket.resume();
      });
      up.on('error', () => socket.destroy());
      socket.on('close', () => up.destroy());
    };
    socket.on('data', onData);
  }

  /*
    A connection to `port` (published) on node agentId, through the mesh. Returns
    null when that node has no mesh key (an older agent): the caller then refuses,
    unless TNC_MESH_PLAIN=1 allows plain TCP during an upgrade.
  */
  dial(agentId, port) {
    const peer = this.peers.get(String(agentId));
    if (!peer?.publicKey || !peer.address) return null;
    const socket = tls.connect({
      ...TLS_OPTS, host: peer.address, port: peer.port,
      pskCallback: () => ({ psk: this.psk.get(peer.id), identity: this.id }),
      checkServerIdentity: () => undefined,
    });
    socket.write(JSON.stringify({ port: Number(port) }) + '\n');
    return socket;
  }

  /*
    For callers that used net.connect(port, host): a socket to an endpoint
    { nodeAgentId, address, ports } on `port`, or null if it must not be reached.
  */
  connect(endpoint, hostPort) {
    if (this.isSelf(endpoint.nodeAgentId)) return net.connect(hostPort, '127.0.0.1');
    if (!this.known) {
      // a control plane from before the mesh sends no node keys: nothing can be encrypted yet
      if (!this.warned.has('*')) this.log('[mesh] the control plane sends no node keys (older platform): pod traffic between nodes is not encrypted until it is updated');
      this.warned.add('*');
      return endpoint.address ? net.connect(hostPort, endpoint.address) : null;
    }
    const s = this.dial(endpoint.nodeAgentId, hostPort);
    if (s) return s;
    if (process.env.TNC_MESH_PLAIN === '1' && endpoint.address) return net.connect(hostPort, endpoint.address);
    const k = String(endpoint.nodeAgentId);
    if (!this.warned.has(k)) this.log(`[mesh] node ${k} has no mesh key (older thinknagent?): not sending pod traffic to it unencrypted (TNC_MESH_PLAIN=1 allows it)`);
    this.warned.add(k);
    return null;
  }

  close() {
    this.server?.close();
    this.server = null;
  }
}

module.exports = { Mesh, loadNodeKey, pairKey, DEFAULT_PORT };
