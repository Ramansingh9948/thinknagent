'use strict';

/**
 * NodeManager — Cluster Node Registration & Heartbeat
 *
 * K8s mein har worker node ek "Node" object hota hai control plane mein.
 * Kubelet apna node register karta hai aur continuously heartbeat bhejta hai.
 *
 * Hamare system mein:
 *  - thinknagent  = Kubelet  (ye file)
 *  - ThinkNCollab = API Server + etcd  (central hub)
 *
 * Node lifecycle:
 *   1. Boot   → Register karo statedb mein  (Node object create)
 *   2. Active → Heartbeat bhejo har 10s     (Node status update)
 *   3. Dead   → Heartbeat miss hua          (Node NotReady mark)
 *   4. Leave  → Graceful shutdown           (Node delete)
 *
 * Node object structure (K8s se inspired):
 * {
 *   kind: 'Node',
 *   metadata: {
 *     name: 'prod-server-01',
 *     namespace: 'cluster',
 *     labels: { region: 'us-east', gpu: 'false' }
 *   },
 *   spec: {
 *     maxPods: 10,
 *     taints: []
 *   },
 *   status: {
 *     phase: 'Ready' | 'NotReady' | 'Unknown',
 *     capacity: { cpuCores, totalMemMB, diskGB },
 *     allocatable: { cpuPct, memMB },
 *     conditions: [...],
 *     nodeInfo: { os, arch, nodeVersion, agentVersion }
 *     lastHeartbeat: ISO timestamp
 *   }
 * }
 */

const os   = require('os');
const statedb = require('./statedb');

const HEARTBEAT_INTERVAL_MS = 10_000;  // 10s — K8s default bhi 10s hai
const NODE_NAMESPACE        = 'cluster';

class NodeManager {
  constructor({ nodeName, labels = {}, taints = [], maxPods = 10, agentVersion = '0.0.0' } = {}) {
    this.nodeName     = nodeName || os.hostname();
    this.labels       = labels;
    this.taints       = taints;
    this.maxPods      = maxPods;
    this.agentVersion = agentVersion;

    this._heartbeatTimer = null;
    this._metricsGetter  = null;  // injected by agent.js for live CPU/RAM
    this._socket         = null;
  }

  bindSocket(socket) {
    this._socket = socket;
    if (!socket) return;
    socket.on('agent:node:query', () => {
      socket.emit('agent:node:data', { node: this.getNode() });
    });
  }

  // ─── 1. Register Node ─────────────────────────────────────────────────────
  // Jab agent start hota hai — apna Node object statedb mein daalo

  register() {
    const capacity = this._getCapacity();

    const node = statedb.apply('Node', NODE_NAMESPACE, this.nodeName, {
      metadata: {
        labels: this.labels,
        annotations: {
          'thinknagent.io/registered-at': new Date().toISOString(),
        },
      },
      spec: {
        maxPods: this.maxPods,
        taints:  this.taints,
      },
      status: {
        phase:     'Ready',
        capacity,
        allocatable: this._getAllocatable(capacity, {}),
        conditions: [
          this._condition('Ready',          true,  'NodeRegistered',  'Node registered successfully'),
          this._condition('MemoryPressure', false, 'KubeletHasSufficientMemory', 'memory is sufficient'),
          this._condition('DiskPressure',   false, 'KubeletHasNoDiskPressure',   'disk is sufficient'),
        ],
        nodeInfo: {
          os:           process.platform,
          arch:         os.arch(),
          hostname:     os.hostname(),
          nodeVersion:  process.version,
          agentVersion: this.agentVersion,
        },
        runningPods:   0,
        lastHeartbeat: new Date().toISOString(),
      },
    });

    if (this._socket?.connected) {
      this._socket.emit('agent:node:registered', { node });
    }

    console.log(`[node] Registered as Node "${this.nodeName}" in cluster (maxPods: ${this.maxPods})`);
    return this;
  }

  // ─── 2. Start Heartbeat ───────────────────────────────────────────────────
  // Har 10s mein Node status update karo — alive proof

  startHeartbeat() {
    if (this._heartbeatTimer) return;
    this._heartbeatTimer = setInterval(() => this._beat(), HEARTBEAT_INTERVAL_MS);
    console.log(`[node] Heartbeat started (every ${HEARTBEAT_INTERVAL_MS / 1000}s)`);
  }

  stopHeartbeat() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  async _beat() {
    const existing = statedb.get('Node', NODE_NAMESPACE, this.nodeName);
    if (!existing) {
      // Node object missing (DB was wiped?) — re-register
      this.register();
      return;
    }

    const capacity    = this._getCapacity();
    const liveMetrics = this._metricsGetter ? await this._metricsGetter() : {};
    const allocatable = this._getAllocatable(capacity, liveMetrics);
    const runningPods = this._getRunningPodCount();

    // Check for resource pressure
    const memPressure  = allocatable.memMB < 256;                // < 256MB free
    const diskPressure = this._isDiskPressure(capacity);
    const podPressure  = runningPods >= this.maxPods;

    const updated = statedb.patch('Node', NODE_NAMESPACE, this.nodeName, {
      status: {
        phase: 'Ready',
        capacity,
        allocatable,
        runningPods,
        conditions: [
          this._condition('Ready',          !memPressure && !diskPressure, 'HeartbeatOK', 'Node is healthy'),
          this._condition('MemoryPressure', memPressure,  'MemoryPressureDetected', memPressure  ? `Only ${allocatable.memMB}MB free` : 'memory is sufficient'),
          this._condition('DiskPressure',   diskPressure, 'DiskPressureDetected',  diskPressure ? 'disk usage >85%' : 'disk is sufficient'),
          this._condition('PIDPressure',    podPressure,  'PodCapacityReached',    podPressure  ? `${runningPods}/${this.maxPods} pods running` : 'capacity available'),
        ],
        lastHeartbeat: new Date().toISOString(),
      },
    });

    if (this._socket?.connected) {
      this._socket.emit('agent:node:heartbeat', { node: updated });
    }
  }

  // ─── 3. Mark NotReady (disconnect/error par) ─────────────────────────────

  markNotReady(reason = 'Unknown') {
    const updated = statedb.patch('Node', NODE_NAMESPACE, this.nodeName, {
      status: {
        phase: 'NotReady',
        conditions: [
          this._condition('Ready', false, 'NodeNotReady', reason),
        ],
        lastHeartbeat: new Date().toISOString(),
      },
    });
    if (this._socket?.connected) {
      this._socket.emit('agent:node:notready', { nodeName: this.nodeName, reason, node: updated });
    }
    console.log(`[node] Marked as NotReady: ${reason}`);
  }

  // ─── 4. Deregister (graceful shutdown) ────────────────────────────────────

  deregister() {
    this.stopHeartbeat();
    if (this._socket?.connected) {
      this._socket.emit('agent:node:left', { nodeName: this.nodeName });
    }
    statedb.delete('Node', NODE_NAMESPACE, this.nodeName);
    console.log(`[node] Deregistered from cluster.`);
  }

  // ─── 5. Get This Node's Info ──────────────────────────────────────────────

  getNode() {
    return statedb.get('Node', NODE_NAMESPACE, this.nodeName);
  }

  isReady() {
    const node = this.getNode();
    return node?.status?.phase === 'Ready';
  }

  // ─── 6. Helpers ───────────────────────────────────────────────────────────

  _getCapacity() {
    const mem     = os.totalmem();
    const cpus    = os.cpus();
    const diskGB  = this._getDiskGB();
    return {
      cpuCores:  cpus.length,
      totalMemMB: Math.round(mem / 1024 / 1024),
      diskGB,
    };
  }

  _getAllocatable(capacity, liveMetrics) {
    // If live metrics available (injected by agent.js), use real free values
    // Otherwise estimate 70% of total as allocatable
    const freeMB    = liveMetrics.freeMemMB  ?? Math.round(capacity.totalMemMB * 0.7);
    const cpuFreePct= liveMetrics.cpuFreePct ?? 70;
    return {
      memMB:    freeMB,
      cpuPct:   cpuFreePct,
      cpuCores: capacity.cpuCores,
    };
  }

  _getDiskGB() {
    try {
      // Quick estimate from root filesystem
      const { execSync } = require('child_process');
      const out = execSync("df -k / | tail -1 | awk '{print $2}'", { encoding: 'utf8', timeout: 1000 }).trim();
      return Math.round(parseInt(out, 10) / 1024 / 1024); // KB → GB
    } catch (_) { return 0; }
  }

  _isDiskPressure(capacity) {
    try {
      const { execSync } = require('child_process');
      const out = execSync("df -k / | tail -1 | awk '{print $5}' | tr -d '%'", { encoding: 'utf8', timeout: 1000 }).trim();
      return parseInt(out, 10) > 85;
    } catch (_) { return false; }
  }

  _getRunningPodCount() {
    // Count Pods in statedb that are Running/Ready on this node
    const pods = statedb.list('Pod');
    return pods.filter(p =>
      p.spec?.nodeName === this.nodeName &&
      (p.status?.phase === 'Running' || p.status?.phase === 'Ready')
    ).length;
  }

  _condition(type, status, reason, message) {
    return {
      type,
      status:             status ? 'True' : 'False',
      reason,
      message,
      lastTransitionTime: new Date().toISOString(),
    };
  }

  // ─── Inject live metrics getter from agent.js ────────────────────────────
  setMetricsGetter(fn) {
    this._metricsGetter = fn;
  }
}

module.exports = NodeManager;
