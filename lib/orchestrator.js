'use strict';

const fs           = require('fs');
const path         = require('path');
const os           = require('os');
const ContainerEngine = require('./container');
const ProbeRunner  = require('./probes');
const capabilities = require('./capabilities');
const audit        = require('./audit');

const PODS_STORE_PATH  = path.join(os.homedir(), '.thinknagent', 'pods.json');
const RECONCILE_INTERVAL_MS = 10_000; // 10 seconds — same as K8s default

// ─── Restart backoff policy ───────────────────────────────────────────────────
// Fibonacci-style backoff (seconds): 1, 1, 2, 3, 5, 8... capped at 60s
const BACKOFF_CAPS = [1, 1, 2, 3, 5, 8, 13, 21, 34, 60];
function getBackoffMs(restartCount) {
  const idx = Math.min(restartCount, BACKOFF_CAPS.length - 1);
  return BACKOFF_CAPS[idx] * 1000;
}

/**
 * OrchestratorEngine — Kubernetes-style Pod Lifecycle Manager
 *
 * Responsibilities:
 *  1. Accept declarative Pod Specs from the ThinkNCollab dashboard / AI agent
 *  2. Run containers via ContainerEngine (crun / docker / nerdctl / thinknsh)
 *  3. Persist desired state to ~/.thinknagent/pods.json (crash-safe)
 *  4. Continuously reconcile actual container state vs desired state
 *  5. Run Liveness & Readiness probes on each container
 *  6. Auto-restart crashed containers with backoff policy
 *  7. Emit real-time pod events back to dashboard via WebSocket
 */
class OrchestratorEngine {
  constructor() {
    this.containers = new ContainerEngine();
    this.probes     = new ProbeRunner();

    // In-memory pod state: Map<podName, podRecord>
    // podRecord = { spec, status, restartCount, lastStartedAt, readyAt }
    this._pods = new Map();

    this._socket        = null;
    this._reconcileTimer = null;
    this._loadPodStore();
  }

  // ─── 1. Pod Store Persistence ────────────────────────────────────────────

  _loadPodStore() {
    try {
      if (fs.existsSync(PODS_STORE_PATH)) {
        const raw = JSON.parse(fs.readFileSync(PODS_STORE_PATH, 'utf8'));
        for (const [name, record] of Object.entries(raw)) {
          // Only restore "running" desired pods — crashed pods that were deleted stay deleted
          if (record.spec) {
            this._pods.set(name, {
              ...record,
              status: 'pending', // Will be re-evaluated by reconcile loop
              restartCount: record.restartCount || 0,
            });
          }
        }
        console.log(`[orchestrator] Loaded ${this._pods.size} pod spec(s) from store.`);
      }
    } catch (err) {
      console.warn(`[orchestrator] Could not load pod store: ${err.message}`);
    }
  }

  _savePodStore() {
    try {
      const dir = path.dirname(PODS_STORE_PATH);
      fs.mkdirSync(dir, { recursive: true });
      const data = {};
      for (const [name, record] of this._pods) {
        data[name] = record;
      }
      fs.writeFileSync(PODS_STORE_PATH, JSON.stringify(data, null, 2), { mode: 0o600 });
    } catch (err) {
      console.warn(`[orchestrator] Could not save pod store: ${err.message}`);
    }
  }

  // ─── 2. Apply Pod Spec (K8s: kubectl apply) ───────────────────────────────

  async applyPod(spec) {
    const podName = spec?.metadata?.name;
    if (!podName || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(String(podName))) {
      throw new Error('Pod spec missing or invalid metadata.name');
    }

    const containers = spec?.spec?.containers;
    if (!Array.isArray(containers) || containers.length === 0) {
      throw new Error('Pod spec must have at least one container defined in spec.containers');
    }

    if (process.env.THINKNAGENT_ALLOW_HOST_EXEC !== '1') {
      for (const c of containers) {
        if (c?.probes?.liveness?.exec || c?.probes?.readiness?.exec) {
          throw new Error('Host exec probes are disabled by default for security');
        }
      }
    }

    const existing = this._pods.get(podName);

    // If pod already running, do a rolling update instead
    if (existing && (existing.status === 'running' || existing.status === 'ready')) {
      return this._rollingUpdate(podName, spec, existing);
    }

    // New pod — create it
    const record = {
      spec,
      status: 'pending',
      containerId: null,
      restartCount: 0,
      lastStartedAt: null,
      readyAt: null,
      events: [],
    };
    this._pods.set(podName, record);
    this._savePodStore();

    this._emit('agent:pod:status', { name: podName, status: 'pending', spec });
    this._logEvent(podName, 'Scheduled', `Pod ${podName} accepted and scheduled.`);

    try {
      await this._startPodContainers(podName, spec);
      return { success: true, name: podName, status: 'running' };
    } catch (err) {
      this._setPodStatus(podName, 'error', { error: err.message });
      return { success: false, name: podName, error: err.message };
    }
  }

  // ─── 3. Start All Containers in a Pod ────────────────────────────────────

  async _startPodContainers(podName, spec) {
    const containers = spec.spec.containers;
    const namespace  = spec.metadata?.namespace || 'default';

    // For now: run first container (multi-container pods = future work)
    const c = containers[0];

    const containerName = `tnc-${podName}-${c.name || 'main'}`;
    console.log(`[orchestrator] Starting container ${containerName} for pod ${podName}...`);

    const result = await this.containers.runContainer({
      image:     c.image,
      name:      containerName,
      ports:     c.ports  || [],
      env:       c.env    || {},
      volumes:   c.volumes || [],
      memory:    c.resources?.memory || null,
      cmd:       c.command || '',
      detach:    true,
      namespace,
    });

    if (!result.success) {
      throw new Error(result.error || 'Container start failed');
    }

    const record = this._pods.get(podName);
    if (record) {
      record.containerId     = result.containerId;
      record.containerName   = containerName;
      record.lastStartedAt   = new Date().toISOString();
      record.tool            = result.tool;
      this._setPodStatus(podName, 'running');
      this._savePodStore();
    }

    console.log(`[orchestrator] Pod ${podName} running as ${containerName} (tool: ${result.tool})`);
    this._logEvent(podName, 'Started', `Container ${containerName} started via ${result.tool}.`);

    // ── Kick off health probes ────────────────────────────────────────────
    this._startProbes(podName, c, containers[0]);
  }

  // ─── 4. Health Probes Setup ───────────────────────────────────────────────

  _startProbes(podName, containerSpec) {
    const { probes = {} } = containerSpec;

    if (probes.liveness) {
      this.probes.start({
        podName,
        probeType:        'liveness',
        probe:             probes.liveness,
        initialDelaySec:   probes.liveness.initialDelaySeconds  || 5,
        intervalSec:       probes.liveness.intervalSeconds       || 10,
        timeoutSec:        probes.liveness.timeoutSeconds        || 3,
        failureThreshold:  probes.liveness.failureThreshold      || 3,
        successThreshold:  1,
        onFail: ({ podName: name, consecutiveFails }) => {
          console.error(`[orchestrator] Liveness probe FAILED for pod ${name} — restarting!`);
          this._logEvent(name, 'LivenessFailed', `Liveness probe failed ${consecutiveFails}x — triggering restart.`);
          this._restartPod(name, 'LivenessProbeFailure');
        },
      });
    }

    if (probes.readiness) {
      const record = this._pods.get(podName);
      if (record) record.status = 'running'; // Stay "running" until ready

      this.probes.start({
        podName,
        probeType:        'readiness',
        probe:             probes.readiness,
        initialDelaySec:   probes.readiness.initialDelaySeconds  || 3,
        intervalSec:       probes.readiness.intervalSeconds       || 5,
        timeoutSec:        probes.readiness.timeoutSeconds        || 2,
        failureThreshold:  probes.readiness.failureThreshold      || 3,
        successThreshold:  probes.readiness.successThreshold      || 1,
        onReady: ({ podName: name }) => {
          this._setPodStatus(name, 'ready');
          this._logEvent(name, 'Ready', 'Readiness probe passed — pod is accepting traffic.');
        },
        onFail: ({ podName: name }) => {
          const r = this._pods.get(name);
          if (r?.status === 'ready') {
            this._setPodStatus(name, 'not-ready');
            this._logEvent(name, 'NotReady', 'Readiness probe failing — pod removed from traffic rotation.');
          }
        },
      });
    } else {
      // No readiness probe → immediately mark as ready
      this._setPodStatus(podName, 'ready');
    }
  }

  // ─── 5. Reconciliation Loop ───────────────────────────────────────────────
  // "Desired state vs Actual state" — the heart of Kubernetes

  startReconcileLoop() {
    if (this._reconcileTimer) return;
    this._reconcileTimer = setInterval(() => this._reconcile(), RECONCILE_INTERVAL_MS);
    console.log(`[orchestrator] Reconciliation loop started (every ${RECONCILE_INTERVAL_MS / 1000}s)`);
  }

  stopReconcileLoop() {
    if (this._reconcileTimer) {
      clearInterval(this._reconcileTimer);
      this._reconcileTimer = null;
    }
  }

  async _reconcile() {
    if (this._pods.size === 0) return;

    for (const [podName, record] of this._pods) {
      const restartPolicy = record.spec?.spec?.restartPolicy || 'Always';

      // Skip pods that are intentionally deleted / errored with no restart policy
      if (record.status === 'deleted') continue;
      if (record.status === 'error' && restartPolicy === 'Never') continue;

      // Check if the container is still alive
      const alive = await this._isContainerAlive(record.containerName);

      if (!alive && (record.status === 'running' || record.status === 'ready')) {
        console.warn(`[orchestrator] Pod ${podName} container died! Policy: ${restartPolicy}`);
        this._logEvent(podName, 'Crashed', `Container ${record.containerName} exited unexpectedly.`);

        if (restartPolicy === 'Always' || restartPolicy === 'OnFailure') {
          await this._restartPod(podName, 'ContainerCrashed');
        } else {
          this._setPodStatus(podName, 'completed');
        }
      }
    }
  }

  async _isContainerAlive(containerName) {
    if (!containerName) return false;
    try {
      const { containers } = await this.containers.listContainers();
      return containers.some(c =>
        (c.name === containerName || c.id?.startsWith(containerName)) &&
        /running|up/i.test(c.status || '')
      );
    } catch (_) {
      return false; // Assume dead on error
    }
  }

  // ─── 6. Auto-Restart with Backoff ─────────────────────────────────────────

  async _restartPod(podName, reason) {
    const record = this._pods.get(podName);
    if (!record) return;

    // Stop existing probes before restart
    this.probes.stopPod(podName);

    record.status       = 'restarting';
    record.restartCount = (record.restartCount || 0) + 1;
    const backoffMs     = getBackoffMs(record.restartCount);

    this._emit('agent:pod:restart', {
      name: podName,
      reason,
      restartCount: record.restartCount,
      backoffSecs: backoffMs / 1000,
    });

    console.log(`[orchestrator] Restarting pod ${podName} in ${backoffMs / 1000}s (attempt #${record.restartCount}, reason: ${reason})`);
    this._logEvent(podName, 'Restarting', `Restart #${record.restartCount} scheduled in ${backoffMs / 1000}s. Reason: ${reason}`);

    // First: stop old container (best-effort)
    if (record.containerName) {
      try {
        await this.containers.stopContainer(record.containerName, {
          namespace: record.spec?.metadata?.namespace || 'default',
        });
      } catch (_) {}
    }

    // Wait for backoff, then restart
    setTimeout(async () => {
      try {
        await this._startPodContainers(podName, record.spec);
      } catch (err) {
        console.error(`[orchestrator] Restart of ${podName} failed: ${err.message}`);
        this._setPodStatus(podName, 'error', { error: err.message });
      }
    }, backoffMs);
  }

  // ─── 7. Rolling Update (Zero-Downtime Deploy) ─────────────────────────────

  async _rollingUpdate(podName, newSpec, existing) {
    console.log(`[orchestrator] Rolling update for pod ${podName}...`);
    this._logEvent(podName, 'RollingUpdate', `Deploying new version of pod ${podName}.`);
    this._emit('agent:pod:rollout_started', { name: podName });

    const namespace     = newSpec.metadata?.namespace || 'default';
    const newContainer  = newSpec.spec.containers[0];
    const tempName      = `tnc-${podName}-canary-${Date.now().toString(36)}`;

    try {
      // Start the new (canary) container
      const result = await this.containers.runContainer({
        image:   newContainer.image,
        name:    tempName,
        ports:   [],         // Canary doesn't bind ports yet
        env:     newContainer.env || {},
        volumes: newContainer.volumes || [],
        memory:  newContainer.resources?.memory || null,
        cmd:     newContainer.command || '',
        detach:  true,
        namespace,
      });

      if (!result.success) throw new Error(result.error || 'Canary container failed');

      // Wait for readiness (simplified: wait initialDelay + 5s)
      const readyDelay = (newContainer.probes?.readiness?.initialDelaySeconds || 3) + 5;
      console.log(`[orchestrator] Canary up — waiting ${readyDelay}s for readiness...`);
      await new Promise(r => setTimeout(r, readyDelay * 1000));

      // Stop old container
      if (existing.containerName) {
        await this.containers.stopContainer(existing.containerName, { namespace });
        console.log(`[orchestrator] Old container ${existing.containerName} stopped.`);
      }

      // Promote canary → rename tracking to actual pod record
      existing.spec          = newSpec;
      existing.containerId   = result.containerId;
      existing.containerName = tempName;
      existing.lastStartedAt = new Date().toISOString();
      existing.restartCount  = 0;
      existing.tool          = result.tool;
      this._setPodStatus(podName, 'running');
      this._savePodStore();

      // Restart probes with new spec
      this.probes.stopPod(podName);
      this._startProbes(podName, newContainer);

      this._emit('agent:pod:rollout_done', { name: podName, success: true });
      this._logEvent(podName, 'RolloutDone', 'Rolling update completed successfully.');
      return { success: true, name: podName, status: 'running', rolling: true };

    } catch (err) {
      // Canary failed — old container still running, no downtime
      this._emit('agent:pod:rollout_done', { name: podName, success: false, error: err.message });
      this._logEvent(podName, 'RolloutFailed', `Rolling update failed: ${err.message}. Old version still running.`);
      return { success: false, name: podName, error: err.message };
    }
  }

  // ─── 8. Delete Pod ────────────────────────────────────────────────────────

  async deletePod(podName) {
    const record = this._pods.get(podName);
    if (!record) return { success: false, error: `Pod ${podName} not found.` };

    // Stop all probes
    this.probes.stopPod(podName);

    // Stop container
    if (record.containerName) {
      try {
        await this.containers.stopContainer(record.containerName, {
          namespace: record.spec?.metadata?.namespace || 'default',
        });
      } catch (_) {}
    }

    record.status = 'deleted';
    this._pods.delete(podName);
    this._savePodStore();

    this._emit('agent:pod:deleted', { name: podName });
    console.log(`[orchestrator] Pod ${podName} deleted.`);
    return { success: true, name: podName };
  }

  // ─── 9. List All Pods ─────────────────────────────────────────────────────

  listPods() {
    const pods = [];
    for (const [name, record] of this._pods) {
      pods.push({
        name,
        status:       record.status,
        containerId:  record.containerId,
        containerName: record.containerName,
        image:        record.spec?.spec?.containers?.[0]?.image,
        namespace:    record.spec?.metadata?.namespace || 'default',
        restartCount: record.restartCount,
        lastStartedAt: record.lastStartedAt,
        readyAt:      record.readyAt,
        tool:         record.tool,
        events:       (record.events || []).slice(-5), // Last 5 events
      });
    }
    return pods;
  }

  getPod(podName) {
    const record = this._pods.get(podName);
    if (!record) return null;
    return { name: podName, ...record };
  }

  // ─── 10. Status Helpers ───────────────────────────────────────────────────

  _setPodStatus(podName, status, extra = {}) {
    const record = this._pods.get(podName);
    if (!record) return;
    record.status = status;
    if (status === 'ready') record.readyAt = new Date().toISOString();
    Object.assign(record, extra);
    this._savePodStore();
    this._emit('agent:pod:status', { name: podName, status, ...extra });
  }

  _logEvent(podName, reason, message) {
    const record = this._pods.get(podName);
    if (!record) return;
    if (!record.events) record.events = [];
    const event = { ts: new Date().toISOString(), reason, message };
    record.events.push(event);
    if (record.events.length > 50) record.events = record.events.slice(-50);
    this._emit('agent:pod:event', { name: podName, event });
  }

  _emit(event, data) {
    if (this._socket?.connected) {
      this._socket.emit(event, data);
    }
  }

  // ─── 11. WebSocket Bridge ─────────────────────────────────────────────────

  bindSocket(socket, connection = null) {
    if (!socket) return;
    this._socket = socket;
    const requireRole = (role) => {
      if (connection && typeof connection.hasRole === 'function' && !connection.hasRole(role)) {
        return false;
      }
      return true;
    };

    // Apply (create/update) a pod
    socket.on('agent:pod:apply', async (spec) => {
      if (!capabilities.isEnabled('containers')) {
        audit.log('pod:apply', 'denied', { pod: spec?.metadata?.name, reason: 'local_cap_disabled' });
        return socket.emit('agent:pod:apply_result', {
          success: false,
          error: 'Local capability disabled — run "thinknagent cap enable containers" on the server to allow pod orchestration'
        });
      }
      if (!requireRole('admin')) {
        audit.log('pod:apply', 'denied', { pod: spec?.metadata?.name, reason: 'insufficient_role' });
        return socket.emit('agent:pod:apply_result', { success: false, error: 'Insufficient role — admin access required to apply pods' });
      }
      console.log(`[orchestrator] Received pod:apply for "${spec?.metadata?.name}"`);
      try {
        const result = await this.applyPod(spec);
        audit.log('pod:apply', result?.success ? 'ok' : 'error', { pod: spec?.metadata?.name });
        socket.emit('agent:pod:apply_result', result);
      } catch (err) {
        audit.log('pod:apply', 'error', { pod: spec?.metadata?.name, error: err.message });
        socket.emit('agent:pod:apply_result', { success: false, error: err.message });
      }
    });

    // Delete a pod
    socket.on('agent:pod:delete', async ({ name }) => {
      if (!capabilities.isEnabled('containers')) {
        audit.log('pod:delete', 'denied', { pod: name, reason: 'local_cap_disabled' });
        return socket.emit('agent:pod:delete_result', {
          success: false,
          error: 'Local capability disabled — run "thinknagent cap enable containers" on the server'
        });
      }
      if (!requireRole('admin')) {
        audit.log('pod:delete', 'denied', { pod: name, reason: 'insufficient_role' });
        return socket.emit('agent:pod:delete_result', { success: false, error: 'Insufficient role — admin access required to delete pods' });
      }
      const result = await this.deletePod(name);
      audit.log('pod:delete', result?.success ? 'ok' : 'error', { pod: name });
      socket.emit('agent:pod:delete_result', result);
    });

    // List all pods
    socket.on('agent:pod:list', () => {
      if (!requireRole('monitor')) return;
      socket.emit('agent:pod:list_data', { pods: this.listPods() });
    });

    // Get single pod detail
    socket.on('agent:pod:describe', ({ name }) => {
      if (!requireRole('monitor')) return;
      const pod = this.getPod(name);
      socket.emit('agent:pod:describe_data', pod
        ? { success: true, pod }
        : { success: false, error: `Pod ${name} not found.` }
      );
    });

    // Re-sync: send current state of all pods to dashboard
    socket.on('agent:pod:sync', () => {
      if (!requireRole('monitor')) return;
      socket.emit('agent:pod:list_data', { pods: this.listPods() });
    });

    console.log('[orchestrator] WebSocket bridge bound — listening for pod events.');

    // On connection, start reconcile loop and send current state
    this.startReconcileLoop();
    socket.emit('agent:pod:list_data', { pods: this.listPods() });
  }

  // ─── 12. Cleanup ─────────────────────────────────────────────────────────

  stop() {
    this.stopReconcileLoop();
    this.probes.stopAll();
    console.log('[orchestrator] OrchestratorEngine stopped.');
  }
}

module.exports = OrchestratorEngine;
