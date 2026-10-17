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
 */

const fs   = require('fs');
const os   = require('os');
const path = require('path');
const { DockClient } = require('./dockClient');

const RECONCILE_MS = 5000;
const HEARTBEAT_MS = 10000;
const MAX_BACKOFF_MS = 60000;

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
                emit = () => {}, log = console.log, labels = {}, nodeId = os.hostname() } = {}) {
    this.dock = dock;
    this.nodeId = nodeId;     // containers are labelled tnc.node=<nodeId>; others are never touched
    this.stateFile = path.join(stateDir, 'desired.json');
    this.emit = emit;
    this.log = log;
    this.labels = labels;
    this.desired = this._load();
    this.backoff = new Map();     // pod → { attempts, until }
    this.failures = new Map();    // pod → message
    this.lastReport = '';
    this.reconciling = null;
    this.timers = [];
  }

  _load() {
    try {
      return JSON.parse(fs.readFileSync(this.stateFile, 'utf8')).pods || [];
    } catch (_) {
      return [];
    }
  }

  /* ── wiring ────────────────────────────────────────────────────────────── */

  bind(socket) {
    socket.off?.('dock:pods:sync');
    socket.on('dock:pods:sync', msg => this.onSync(msg));
    this.emit = (event, payload) => socket.emit(event, payload);
  }

  start() {
    if (this.timers.length) return;
    this.timers.push(setInterval(() => this.reconcile(), RECONCILE_MS));
    this.timers.push(setInterval(() => this.heartbeat(), HEARTBEAT_MS));
    this.heartbeat();
    this.reconcile();
  }

  stop() {
    this.timers.forEach(clearInterval);
    this.timers = [];
  }

  onSync({ pods = [] } = {}) {
    this.desired = pods;
    writeAtomic(this.stateFile, JSON.stringify({ savedAt: new Date().toISOString(), pods }, null, 2));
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
      if (p.hostPort) portBindings[key] = [{ HostPort: String(p.hostPort) }];
    }
    const hc = t.healthcheck;
    const volumeScope = t.stack || pod.deployment;
    const body = {
      Image: t.image,
      ...(t.command ? { Entrypoint: t.command } : {}),
      ...(t.args ? { Cmd: t.args } : {}),
      Env: Object.entries(t.env || {}).map(([k, v]) => `${k}=${v}`),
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
        PortBindings: portBindings,
        Memory: Math.round(t.resources.memoryMB * 1024 * 1024),
        NanoCpus: Math.round(t.resources.cpu * 1e9),
        Binds: (t.volumes || []).map(v => `tnc-${volumeScope}-${v.name}:${v.containerPath}${v.readOnly ? ':ro' : ''}`),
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
      pods.push({
        name: pod.name,
        phase: st.Running ? 'Running' : (st.Status === 'exited' ? 'Failed' : 'Pending'),
        ready: !!st.Running && (!health || health === 'healthy'),
        ip,
        restartCount: info?.RestartCount || 0,
        message: st.Running ? (health && health !== 'healthy' ? `health: ${health}` : '') : (st.Error || `exited with code ${st.ExitCode}`),
      });
    }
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
