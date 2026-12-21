'use strict';

/**
 * Kubelet (serverSystem) — runs the pods the ThinkNCollab control plane
 * assigns to this server, using the local dock engine.
 *
 *   control plane ──dock:pods:sync {pods}──▶ desired.json (on disk) ──▶ reconcile ──▶ dock
 *   control plane ◀──dock:pod:status / dock:node:status── reports
 *
 * Tikau by design:
 *  - The desired pod list is cached on disk, so after an agent restart or
 *    while the control plane is unreachable, pods keep running and crashed
 *    ones are restarted.
 *  - Reconcile is level-triggered (compare desired vs actual every 5 s), so a
 *    missed message or a manual `docker rm` heals itself.
 *  - Containers are labelled tnc.managed=serverSystem; anything else on the
 *    server is never touched.
 *
 * Encryption: pod traffic to other nodes goes through the mesh (mesh.js, TLS
 * authenticated by the node keys); secret values arrive sealed to this node's
 * key (../seal.js) and are opened only here, when a container is created.
 */

const fs   = require('fs');
const os   = require('os');
const path = require('path');
const { DockClient } = require('./dockClient');
const { Ingress } = require('./ingress');
const { ServiceProxy } = require('./serviceProxy');
const { Mesh, loadNodeKey } = require('./mesh');
const { K3s } = require('./k3s');
const seal = require('../seal');

const RECONCILE_MS = 5000;
const HEARTBEAT_MS = 10000;
const MAX_BACKOFF_MS = 60000;
const STATE_VERSION = 1;

// First non-internal IPv4 address: where other nodes reach this node's published ports.
function detectAddress() {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return '127.0.0.1';
}

function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  fs.writeSync(fd, data);
  fs.fsyncSync(fd);
  fs.closeSync(fd);
  fs.renameSync(tmp, file);
}

const secs = s => (s ? Math.round(Number(s) * 1e9) : undefined);

class Kubelet {
  constructor({ dock = new DockClient(), stateDir = path.join(os.homedir(), '.thinknagent', 'serverSystem'),
                emit = () => {}, log = console.log, labels = {}, nodeId = os.hostname(), roomId = () => null,
                meshPort = Number(process.env.TNC_MESH_PORT) || undefined,
                address = process.env.TNC_NODE_ADDRESS || detectAddress(),
                ingressPorts = { http: Number(process.env.TNC_INGRESS_HTTP_PORT) || 80, https: Number(process.env.TNC_INGRESS_HTTPS_PORT) || 443 } } = {}) {
    this.dock = dock;
    this.nodeId = nodeId;     // containers are labelled tnc.node=<nodeId>; others are never touched
    this.stateFile = path.join(stateDir, 'desired.json');
    this.emit = emit;
    this.log = log;
    this.labels = labels;
    const saved = this._loadState();
    this.desired = saved.pods || [];
    this.network = saved.network || { services: [], ingress: [] };
    this.address = address;
    this.roomId = roomId;
    this.nodeKey = loadNodeKey(stateDir);
    this.mesh = new Mesh({ key: this.nodeKey, port: meshPort, log });
    this.mesh.setNodes(this.network.nodes);
    const connect = (e, port) => this.mesh.connect(e, port);
    this.k3s = new K3s({ dock, stateDir, nodeKey: this.nodeKey, address, roomId, log });
    this.ingress = new Ingress({ nodeId, httpPort: ingressPorts.http, httpsPort: ingressPorts.https, log, connect });
    this.serviceProxy = new ServiceProxy({ nodeId, log, connect });
    this.backoff = new Map();     // pod → { attempts, until }
    this.failures = new Map();    // pod → message
    this.readiness = new Map();   // pod → { ready, fails, id } (probe failure threshold)
    this.lastReport = '';
    this.reconciling = null;
    this.timers = [];
  }

  // desired.json carries a format version so an agent upgrade can migrate it
  // (and an older agent never misreads a newer file).
  _loadState() {
    try {
      const state = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      const version = state.version || 1;
      if (version > STATE_VERSION) {
        this.log(`[serverSystem] ${this.stateFile} is from a newer agent (v${version}); waiting for the control plane`);
        return {};
      }
      return state;
    } catch (_) {
      return {};
    }
  }

  /* ── wiring ────────────────────────────────────────────────────────────── */

  bind(socket, connection = null) {
    const requireAdmin = () => !connection || typeof connection.hasRole !== 'function' || connection.hasRole('admin');
    socket.off?.('dock:pods:sync');
    socket.on('dock:pods:sync', msg => {
      if (!requireAdmin()) {
        this.log('[serverSystem] Rejected dock:pods:sync — admin role required');
        return;
      }
      return this.onSync(msg);
    });
    this.k3s.bind(socket, connection);
    this.emit = (event, payload) => socket.emit(event, payload);
  }

  start() {
    if (this.timers.length) return;
    this.log(`[serverSystem] node key ${seal.fingerprint(this.nodeKey.publicKey)} (thinknsh cluster nodes shows the same)`);
    this.mesh.listen();
    this.timers.push(setInterval(() => this.reconcile(), RECONCILE_MS));
    this.timers.push(setInterval(() => this.heartbeat(), HEARTBEAT_MS));
    this.heartbeat();
    this.reconcile();
  }

  stop() {
    this.timers.forEach(clearInterval);
    this.timers = [];
    this.ingress.close();
    this.serviceProxy.close();
    this.mesh.close();
  }

  // A value sealed for this node (thinknsh cluster secret set), opened with its key.
  _open(envelope, name) {
    try {
      return seal.open(envelope, { id: this.mesh.id, ...this.nodeKey }, `room/${this.roomId() || ''}/secret/${name}`);
    } catch (err) {
      throw new Error(`secret ${name}: ${/not sealed/.test(err.message) ? 'not sealed for this server' : 'cannot be opened here'}; set it again with: thinknsh cluster secret set ${name}`);
    }
  }

  onSync({ pods = [], network = { services: [], ingress: [] } } = {}) {
    this.desired = pods;
    this.network = network;
    this.mesh.setNodes(network.nodes);
    writeAtomic(this.stateFile, JSON.stringify({ version: STATE_VERSION, savedAt: new Date().toISOString(), pods, network }, null, 2));
    this.log(`[serverSystem] desired pods: ${pods.map(p => p.name).join(', ') || '(none)'}`);
    return this.reconcile();
  }

  /* ── node status ───────────────────────────────────────────────────────── */

  async heartbeat() {
    const up = await this.dock.ping();
    let dockVersion = null;
    if (up) {
      try { dockVersion = (await this.dock.version()).Version; } catch (_) {}
    }
    this.emit('dock:node:status', {
      name: os.hostname(),
      labels: this.labels,
      capacity: { cpu: os.cpus().length, memoryMB: Math.round(os.totalmem() / 1024 / 1024) },
      dockVersion,
      address: this.address,
      mesh: this.mesh.status(),     // public key + port: other nodes reach this one, and secrets are sealed to it
      k8s: up ? await this.k3s.status().catch(() => null) : null,
      ready: up,
      message: up ? '' : 'dock engine is not running (start it with: thinknsh dock start)',
    });
  }

  /* ── reconcile ─────────────────────────────────────────────────────────── */

  reconcile() {
    if (!this.reconciling) {
      this.reconciling = this._reconcile()
        .catch(err => this.log(`[serverSystem] reconcile error: ${err.message}`))
        .finally(() => { this.reconciling = null; });
    }
    return this.reconciling;
  }

  async _reconcile() {
    if (!(await this.dock.ping())) return;
    const actual = await this.dock.listManaged(this.nodeId);
    const byPod = new Map(actual.map(c => [c.Labels['tnc.pod'], c]));
    const wanted = new Map(this.desired.map(p => [p.name, p]));

    for (const [pod, c] of byPod) {
      if (!wanted.has(pod)) {
        this.log(`[serverSystem] removing ${pod}`);
        await this.dock.remove(c.Id);
        byPod.delete(pod);
        this.backoff.delete(pod);
        this.failures.delete(pod);
      }
    }

    for (const pod of this.desired) {
      let c = byPod.get(pod.name);
      if (pod.draining) continue;    // leaving: keep serving in-flight work until the control plane drops it
      if (c && c.Labels['tnc.template'] !== pod.templateHash) {
        await this.dock.remove(c.Id);
        c = null;
      }
      const b = this.backoff.get(pod.name);
      if (b && Date.now() < b.until) continue;
      try {
        if (!c) {
          await this._create(pod);
        } else if (c.State !== 'running' && c.State !== 'restarting') {
          await this.dock.start(c.Id);
        }
        this.failures.delete(pod.name);
        if (b) this.backoff.delete(pod.name);
      } catch (err) {
        const attempts = (b?.attempts || 0) + 1;
        this.backoff.set(pod.name, { attempts, until: Date.now() + Math.min(1000 * 2 ** attempts, MAX_BACKOFF_MS) });
        this.failures.set(pod.name, err.message);
        this.log(`[serverSystem] ${pod.name}: ${err.message}`);
      }
    }
    await this._report();
    await this._applyNetwork();
  }

  // Ingress routes and cross-node service listeners follow the latest routing table.
  async _applyNetwork() {
    const routes = [];
    for (const r of this.network.ingress || []) {
      if (!r.tls?.sealed) { routes.push(r); continue; }
      try {
        routes.push({ ...r, tls: { cert: this._open(r.tls.cert, r.tls.certSecret), key: this._open(r.tls.key, r.tls.keySecret) } });
      } catch (err) {
        this.log(`[ingress] ${r.host}: ${err.message}`);
        routes.push({ ...r, tls: null });
      }
    }
    await this.ingress.update(routes);
    this.mesh.setAllowedPorts(this.publishedPorts || []);
    const gateways = new Map();
    for (const stack of new Set(this.desired.map(p => p.template.stack).filter(Boolean))) {
      const gw = await this._gateway(`tnc-${stack}`);
      if (gw) gateways.set(stack, gw);
    }
    await this.serviceProxy.update(this.network.services || [], gateways);
  }

  async _gateway(network) {
    try {
      const r = await this.dock.request('GET', `/networks/${encodeURIComponent(network)}`);
      return r.status === 200 ? r.body?.IPAM?.Config?.[0]?.Gateway || null : null;
    } catch (_) {
      return null;
    }
  }

  _containerName(pod) {
    return this.nodeId === os.hostname() ? `tnc-${pod.name}` : `tnc-${this.nodeId}-${pod.name}`;
  }

  _network(pod) {
    return pod.template.stack ? `tnc-${pod.template.stack}` : 'bridge';
  }

  async _create(pod) {
    const t = pod.template;
    await this.dock.ensureImage(t.image);
    const network = this._network(pod);
    if (network !== 'bridge') await this.dock.ensureNetwork(network, { 'tnc.managed': 'serverSystem', 'tnc.stack': t.stack });

    const portBindings = {};
    const exposed = {};
    for (const p of t.ports || []) {
      const key = `${p.containerPort}/${p.protocol || 'tcp'}`;
      exposed[key] = {};
      // every declared port is published (a random node port unless fixed) so
      // ingress and pods on other nodes can reach it
      portBindings[key] = [{ HostPort: p.hostPort ? String(p.hostPort) : '' }];
    }
    const hc = t.healthcheck;
    const volumeScope = t.stack || pod.deployment;
    // "<service> <gateway>" for every other service of the stack: same-node peers
    // resolve directly (dock lists them first), others go through the service proxy
    const extraHosts = [];
    if (network !== 'bridge') {
      const gw = await this._gateway(network);
      for (const s of this.network.services || []) {
        if (gw && s.stack === t.stack && s.service !== t.service) extraHosts.push(`${s.service}:${gw}`);
      }
    }
    const body = {
      Image: t.image,
      ...(t.command ? { Entrypoint: t.command } : {}),
      ...(t.args ? { Cmd: t.args } : {}),
      Env: Object.entries({ ...(t.env || {}), ...Object.fromEntries(Object.entries(t.sealedEnv || {}).map(([k, v]) => [k, this._open(v, t.secretNames?.[k] || k)])) })
        .map(([k, v]) => `${k}=${v}`),
      Hostname: t.service || pod.deployment,
      ExposedPorts: exposed,
      Labels: {
        'tnc.managed': 'serverSystem',
        'tnc.node': this.nodeId,
        'tnc.pod': pod.name,
        'tnc.deployment': pod.deployment,
        'tnc.template': pod.templateHash,
        ...(t.stack ? { 'tnc.stack': t.stack } : {}),
      },
      ...(hc ? { Healthcheck: { Test: hc.test, Interval: secs(hc.intervalSec), Timeout: secs(hc.timeoutSec),
                                Retries: hc.retries, StartPeriod: secs(hc.startPeriodSec) } } : {}),
      HostConfig: {
        NetworkMode: network,
        RestartPolicy: { Name: 'always' },
        LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
        SecurityOpt: ['no-new-privileges'],
        PortBindings: portBindings,
        Memory: Math.round(t.resources.memoryMB * 1024 * 1024),
        NanoCpus: Math.round(t.resources.cpu * 1e9),
        Binds: (t.volumes || []).map(v => `tnc-${volumeScope}-${v.name}:${v.containerPath}${v.readOnly ? ':ro' : ''}`),
        ExtraHosts: extraHosts,
      },
      ...(network !== 'bridge' ? { NetworkingConfig: { EndpointsConfig: { [network]: { Aliases: [t.service || pod.deployment] } } } } : {}),
    };
    this.log(`[serverSystem] starting ${pod.name} (${t.image})`);
    const { Id } = await this.dock.create(this._containerName(pod), body);
    await this.dock.start(Id);
  }

  async _report() {
    const actual = await this.dock.listManaged(this.nodeId);
    const byPod = new Map(actual.map(c => [c.Labels['tnc.pod'], c]));
    const pods = [];
    for (const pod of this.desired) {
      const c = byPod.get(pod.name);
      const failure = this.failures.get(pod.name);
      if (!c) {
        pods.push({ name: pod.name, phase: failure ? 'Failed' : 'Pending', ready: false, restartCount: 0, message: failure || 'creating' });
        continue;
      }
      let info = null;
      try { info = await this.dock.inspect(c.Id); } catch (_) {}
      const st = info?.State || {};
      const health = st.Health?.Status;
      const net = info?.NetworkSettings?.Networks || {};
      const ip = (net[this._network(pod)] || Object.values(net)[0] || {}).IPAddress || '';
      const ports = Object.entries(info?.NetworkSettings?.Ports || {})
        .filter(([, b]) => b && b[0]?.HostPort)
        .map(([k, b]) => ({ containerPort: Number(k.split('/')[0]), hostPort: Number(b[0].HostPort) }));
      // readiness: the healthcheck when there is one, else a TCP probe of the first
      // port; once ready, a pod turns unready only after 3 failed probes in a row
      let ready = !!st.Running && (!health || health === 'healthy');
      if (ready && !health && (pod.template.ports || []).length) {
        let ok = ready;
        try {
          const r = await this.dock.request('GET', `/containers/${c.Id}/probe?port=${pod.template.ports[0].containerPort}`, null, { timeout: 5000 });
          if (r.status === 200) ok = !!r.body?.ok;          // older dock without probe: "running" counts
        } catch (_) { ok = false; }
        const prev = this.readiness.get(pod.name) || { ready: false, fails: 0, id: c.Id };
        const sameContainer = prev.id === c.Id;
        const fails = ok ? 0 : (sameContainer ? prev.fails + 1 : 1);
        ready = ok || (sameContainer && prev.ready && fails < 3);
        this.readiness.set(pod.name, { ready, fails, id: c.Id });
      }
      pods.push({
        name: pod.name,
        phase: st.Running ? 'Running' : (st.Status === 'exited' ? 'Failed' : 'Pending'),
        ready,
        ip,
        ports,
        restartCount: info?.RestartCount || 0,
        message: st.Running ? (health && health !== 'healthy' ? `health: ${health}` : '') : (st.Error || `exited with code ${st.ExitCode}`),
      });
    }
    // the mesh forwards only to what this node's pods publish
    this.publishedPorts = pods.flatMap(p => (p.ports || []).map(x => x.hostPort));
    // removed-but-not-yet-gone pods are simply absent, which tells the control plane they are gone
    const report = JSON.stringify(pods);
    if (report !== this.lastReport || Date.now() - (this.lastReportAt || 0) > 15000) {
      this.lastReport = report;
      this.lastReportAt = Date.now();
      this.emit('dock:pod:status', { pods });
    }
    return pods;
  }
}

module.exports = { Kubelet };
