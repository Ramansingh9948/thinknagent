'use strict';

/**
 * K3s — a Kubernetes cluster across the room's servers, set up by the agents.
 *
 * thinknsh cluster k8s up → the control plane picks one node as the server:
 *
 *   control plane ──dock:k8s:server {version, peers}──▶ server node: starts k3s server
 *                                                         (token made here, never sent in clear)
 *   server node  ──dock:k8s:joined {url, tokens: {agentId: sealed}}──▶ control plane
 *   control plane ──dock:k8s:agent {url, token: sealed}──▶ every other node: opens it with its
 *                                                         node key, starts k3s agent
 *
 *   thinknsh cluster k8s kubeconfig → dock:k8s:kubeconfig {publicKey} → the server node
 *   seals the admin kubeconfig to that one-off key; only that CLI can open it.
 *
 * k3s runs in a privileged dock container with host networking (tnc-k3s), its
 * state in the volume tnc-k3s. Pod traffic between nodes is WireGuard
 * (flannel wireguard-native); the API and kubelets talk TLS; Secrets are
 * encrypted at rest (--secrets-encryption).
 */

const crypto = require('crypto');
const fs     = require('fs');
const path   = require('path');
const seal   = require('../seal');
const capabilities = require('../capabilities');
const audit        = require('../audit');

const NAME = 'tnc-k3s';
const VERSION = 'v1.31.4-k3s1';
const keyIdOf = k => seal.fingerprint(k).replace(/-/g, '');

class K3s {
  constructor({ dock, stateDir, nodeKey, address, roomId = () => null, log = console.log }) {
    this.dock = dock;
    this.dir = path.join(stateDir, 'k3s');
    this.nodeKey = nodeKey;
    this.address = address;
    this.roomId = roomId;
    this.log = log;
  }

  _ctx(what) { return `room/${this.roomId() || ''}/k8s/${what}`; }

  async status() {
    const r = await this.dock.request('GET', `/containers/${NAME}/json`).catch(() => null);
    if (!r || r.status !== 200) return null;
    const role = r.body.Config?.Labels?.['tnc.k3s.role'] || null;
    return { role, running: !!r.body.State?.Running, version: (r.body.Config?.Image || '').split(':')[1] || null };
  }

  _token() {
    const file = path.join(this.dir, 'token');
    try { return fs.readFileSync(file, 'utf8').trim(); } catch (_) {}
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const t = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(file, t, { mode: 0o600 });
    return t;
  }

  async _run(role, args, env) {
    const version = this._version;
    const image = `rancher/k3s:${version}`;
    await this.dock.ensureImage(image);
    await this.dock.remove(NAME);
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const { Id } = await this.dock.create(NAME, {
      Image: image, Cmd: args, Env: env, Hostname: require('os').hostname(),
      Labels: { 'tnc.managed': 'k3s', 'tnc.k3s.role': role },
      HostConfig: {
        Privileged: true, UsernsMode: 'host', NetworkMode: 'host', PidMode: 'host',
        Tmpfs: { '/run': '', '/var/run': '' },
        Binds: [`${NAME}:/var/lib/rancher/k3s`, `${this.dir}:/output`, '/lib/modules:/lib/modules:ro'],
        RestartPolicy: { Name: 'unless-stopped' },
      },
    });
    await this.dock.start(Id);
  }

  _common() {
    return [`--node-ip=${this.address}`, `--node-external-ip=${this.address}`, '--flannel-backend=wireguard-native'];
  }

  /*
    peers: [{ agentId, mesh: { key } }] — the other nodes; the join token is
    sealed to each one's key. Returns { url, tokens }.
  */
  async server({ version = VERSION, peers = [] } = {}) {
    if (!/^v\d+\.\d+\.\d+[-+.\w]*$/.test(version)) throw new Error(`invalid k3s version ${version}`);
    this._version = version;
    const token = this._token();
    const st = await this.status();
    if (!(st?.role === 'server' && st.running && st.version === version)) {
      await this._run('server', ['server', '--disable=traefik', '--secrets-encryption', ...this._common(),
        `--tls-san=${this.address}`, '--write-kubeconfig-mode=600'],
        [`K3S_TOKEN=${token}`, 'K3S_KUBECONFIG_OUTPUT=/output/kubeconfig.yaml', 'K3S_KUBECONFIG_MODE=600']);
      this.log(`[k3s] server started (${version})`);
    }
    const url = `https://${this.address}:6443`;
    const tokens = {};
    for (const p of peers) {
      if (!seal.isPublicKey(p.mesh?.key)) continue;
      tokens[p.agentId] = seal.seal(JSON.stringify({ url, token }), [{ id: keyIdOf(p.mesh.key), publicKey: p.mesh.key }], this._ctx('join'));
    }
    return { url, tokens, version };
  }

  // envelope: sealed { url, token } from the server node
  async agent({ version = VERSION, envelope }) {
    if (!/^v\d+\.\d+\.\d+[-+.\w]*$/.test(version)) throw new Error(`invalid k3s version ${version}`);
    this._version = version;
    const { url, token } = JSON.parse(seal.open(envelope, { id: keyIdOf(this.nodeKey.publicKey), ...this.nodeKey }, this._ctx('join')));
    if (!/^https:\/\/[0-9a-zA-Z.:[\]-]+:\d+$/.test(url) || !/^[0-9a-f]{64}$/.test(token)) throw new Error('bad join information');
    const st = await this.status();
    if (st?.role === 'agent' && st.running && st.version === version) return;
    await this._run('agent', ['agent', ...this._common()], [`K3S_URL=${url}`, `K3S_TOKEN=${token}`]);
    this.log(`[k3s] joined ${url} as an agent (${version})`);
  }

  // The admin kubeconfig, pointing at this node, sealed to publicKey (the asking CLI's one-off key).
  async kubeconfig(publicKey) {
    if (!seal.isPublicKey(publicKey)) throw new Error('bad public key');
    const st = await this.status();
    if (st?.role !== 'server') throw new Error('this node is not the Kubernetes server');
    const text = fs.readFileSync(path.join(this.dir, 'kubeconfig.yaml'), 'utf8').replace(/https:\/\/127\.0\.0\.1:6443/g, `https://${this.address}:6443`);
    return seal.seal(text, [{ id: 'cli', publicKey }], this._ctx('kubeconfig'));
  }

  async down({ purge = false } = {}) {
    await this.dock.remove(NAME);
    if (purge) {
      await this.dock.request('DELETE', `/volumes/${NAME}?force=1`).catch(() => {});
      fs.rmSync(this.dir, { recursive: true, force: true });
    }
    this.log(`[k3s] stopped${purge ? ' and removed' : ''}`);
  }

  bind(socket, connection = null) {
    const requireAdmin = () => !connection || typeof connection.hasRole !== 'function' || connection.hasRole('admin');
    const requireK3sCap = () => !connection || capabilities.isEnabled('k3s');
    const reply = (event, ack, fn) => {
      if (!requireK3sCap()) {
        const err = 'Local capability disabled — run "thinknagent cap enable k3s" on the server to allow privileged k3s operations';
        audit.log(event, 'denied', { reason: 'local_cap_disabled' });
        this.log(`[k3s] Rejected ${event}: ${err}`);
        if (typeof ack === 'function') ack({ ok: false, error: err });
        return;
      }
      if (!requireAdmin()) {
        const err = 'Insufficient role — admin access required for k3s control';
        audit.log(event, 'denied', { reason: 'insufficient_role' });
        this.log(`[k3s] Rejected ${event}: ${err}`);
        if (typeof ack === 'function') ack({ ok: false, error: err });
        return;
      }
      return Promise.resolve().then(fn)
        .then(r => {
          audit.log(event, 'ok', {});
          if (typeof ack === 'function') ack({ ok: true, ...(r || {}) });
        })
        .catch(err => {
          audit.log(event, 'error', { error: err.message });
          this.log(`[k3s] ${err.message}`);
          if (typeof ack === 'function') ack({ ok: false, error: err.message });
        });
    };
    for (const ev of ['dock:k8s:server', 'dock:k8s:agent', 'dock:k8s:kubeconfig', 'dock:k8s:down']) socket.off?.(ev);
    socket.on('dock:k8s:server', (msg = {}, ack) => reply('dock:k8s:server', ack, () => this.server(msg)));
    socket.on('dock:k8s:agent', (msg = {}, ack) => reply('dock:k8s:agent', ack, () => this.agent(msg)));
    socket.on('dock:k8s:kubeconfig', (msg = {}, ack) => reply('dock:k8s:kubeconfig', ack, async () => ({ kubeconfig: await this.kubeconfig(msg.publicKey) })));
    socket.on('dock:k8s:down', (msg = {}, ack) => reply('dock:k8s:down', ack, () => this.down({ purge: !!msg.purge })));
  }
}

module.exports = { K3s, VERSION, NAME };
