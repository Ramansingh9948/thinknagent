'use strict';

const path          = require('path');
const Connection    = require('./connect');
const MetricsPoller = require('./metrics');
const LogWatcher    = require('./logwatcher');
const AlertEngine   = require('./alerts');
const ShellBridge   = require('./shell');
const HistoryManager = require('./history');
const ContainerEngine = require('./container');
const OrchestratorEngine = require('./orchestrator');
const statedb       = require('./statedb');
const NodeManager   = require('./node');
const { Kubelet }   = require('./serverSystem/kubelet');
const store         = require('./store');
const chokidar      = require('chokidar');
const fs            = require('fs');

// allowed base dirs for log streaming — only specific, non-writable-by-others paths
// SECURITY FIX: Removed /tmp (world-writable — attacker can create logs there and stream them)
// Removed /root (only needed for root-running deployments — overly broad)
const LOG_PATH_ALLOWLIST = [
  '/var/log',
  '/home',
];

function isSafeLogPath(logPath) {
  if (typeof logPath !== 'string' || !logPath || logPath.includes('\0')) {
    return false;
  }
  const initialResolved = path.resolve(logPath);

  // Resolve symlinks to prevent symlink escapes outside allowlist or into sensitive files
  let resolved = initialResolved;
  try {
    if (fs.existsSync(initialResolved)) {
      resolved = fs.realpathSync(initialResolved);
    } else {
      const parentDir = path.dirname(initialResolved);
      if (fs.existsSync(parentDir)) {
        resolved = path.join(fs.realpathSync(parentDir), path.basename(initialResolved));
      }
    }
  } catch (err) {
    console.warn(`[agent] Rejected log path (realpath check failed): ${initialResolved}`);
    return false;
  }

  // Must be a .log/.txt/.out file (reject binary or unknown extensions)
  if (!resolved.endsWith('.log') && !resolved.endsWith('.txt') && !resolved.endsWith('.out')) {
    console.warn(`[agent] Rejected log path (not a .log/.txt/.out file): ${resolved}`);
    return false;
  }

  // path traversal & symlink escape check — resolved real path must be inside allowlist
  const allowed = LOG_PATH_ALLOWLIST.some(base => resolved.startsWith(base + path.sep) || resolved === base);
  if (!allowed) {
    console.warn(`[agent] Rejected log path (not in allowlist): ${resolved}`);
    return false;
  }

  // sensitive files / directories blocklist
  const BLOCKED = [
    '/etc/passwd', '/etc/shadow', '/etc/sudoers',
    '.ssh', '.gnupg', '.aws', '.env',
    'id_rsa', 'id_ed25519', 'authorized_keys',
    '.thinknagent', '.thinkncollab', 'config.json',
    'session.json', '.npmrc', '.netrc',
  ];
  const blocked = BLOCKED.some(b => resolved.includes(b) || initialResolved.includes(b));
  if (blocked) {
    console.warn(`[agent] Rejected sensitive log path: ${resolved}`);
    return false;
  }

  return true;
}


function validateRules(rules) {
  if (!Array.isArray(rules)) return [];
  return rules.filter(r =>
    r && typeof r.id === 'string' &&
    typeof r.metric === 'string' &&
    typeof r.op === 'string' &&
    typeof r.value === 'number'
  );
}

class Agent {
  constructor() {
    const cfg = store.read();

    this.alerts = new AlertEngine({
      connection: null,
      rules:      cfg.alerts || [],
    });

    this.conn = new Connection({
      serverUrl:    cfg.serverUrl,
      onReady:      ({ role, roomId }) => this._onReady(role, roomId),
      onDisconnect: ({ reason })       => this._onDisconnect(reason),
      onRoleUpdate: ({ role })         => this._onRoleUpdate(role),
    });

    this.alerts.conn = this.conn;
    this.history     = new HistoryManager();

    this.logs  = new LogWatcher({
      connection: this.conn,
      logPaths:   (cfg.logs || []).filter(isSafeLogPath),
    });

    this.metrics = new MetricsPoller({
      connection:    this.conn,
      gpu:           cfg.gpu || false,
      interval:      cfg.interval || 1000,
      onMetricsEmit: (payload) => {
        if (this.logs && typeof this.logs.getApmSummary === 'function') {
          payload.apm = this.logs.getApmSummary();
        }
        this.alerts.evaluate(payload);
        this.history.recordSnapshot(payload);
      },
    });

    this.shell   = new ShellBridge({ connection: this.conn });

    // ── K8s Layer: Node Registration & Heartbeat ──────────────────────────
    const pkg = (() => { try { return require('../package.json'); } catch { return { version: '0.0.0' }; } })();
    this.nodeManager = new NodeManager({
      nodeName:     cfg.name || require('os').hostname(),
      labels:       cfg.nodeLabels  || {},
      taints:       cfg.nodeTaints  || [],
      maxPods:      cfg.maxPods     || 10,
      agentVersion: pkg.version,
    });

    // Inject live CPU/RAM into node heartbeat so scheduler gets real numbers
    this.nodeManager.setMetricsGetter(async () => {
      const last = this.history?.getHistory?.(0.01); // last ~36s of snapshots
      const snap  = last?.[last.length - 1];
      if (!snap) return {};
      return {
        freeMemMB:  Math.round((snap.memory?.free || 0) / 1024 / 1024),
        cpuFreePct: Math.max(0, 100 - (snap.cpu?.usage || 0)),
      };
    });

    this.containers   = new ContainerEngine();
    this.orchestrator = new OrchestratorEngine();

    // serverSystem: run ThinkNCollab cluster pods on this server through dock
    // (disable with "serverSystem": false in the agent config)
    this.serverSystem = cfg.serverSystem === false ? null : new Kubelet({ labels: cfg.nodeLabels || {}, roomId: () => store.read().roomId || null });

    this._active = false;
  }

  start() {
    const cfg = store.read();
    if (!cfg.serverUrl) {
      console.error('[agent] Not initialized.');
      process.exit(1);
    }

    console.log(`[agent] Connecting to ${cfg.serverUrl}...`);
    this.conn.connect();

    // Bind Container Runtime & K8s Orchestrator events with RBAC enforcement
    this.containers.bindSocket(this.conn.socket, this.conn);
    this.orchestrator.bindSocket(this.conn.socket, this.conn);
    this.nodeManager.bindSocket(this.conn.socket);
    if (this.serverSystem) this.serverSystem.bind(this.conn.socket, this.conn);

    this.conn.socket.on('agent:rules_updated', ({ rules }) => {
      const safe = validateRules(rules);
      store.set('alerts', safe);
      this.alerts.reloadRules(safe);
    });

    this.conn.socket.on('agent:send_metrics_now', () => {
      console.log('[agent] Metrics poll requested');
      this.metrics.pollNow();
    });

    this.conn.socket.on('agent:get_apm_traces', ({ limit = 50, requestId }) => {
      const traces = this.logs ? this.logs.getApmTraces(limit) : [];
      this.conn.socket.emit('agent:apm_traces_data', {
        requestId,
        traces,
        summary: this.logs ? this.logs.getApmSummary() : {}
      });
    });

    this.conn.socket.on('agent:get_history', ({ hours, requestId }) => {
      const targetHours = typeof hours === 'number' ? hours : 72;
      console.log(`[agent] Historical metrics requested (${targetHours}h)`);
      const historyData = this.history.getHistory(targetHours);
      this.conn.socket.emit('agent:history_data', {
        requestId,
        hours: targetHours,
        history: historyData
      });
    });

    this.conn.socket.on('agent:send_logs', () => {
      console.log('[agent] Logs refresh requested');
      if (this.logs && this.logs.logPaths) {
        for (const p of this.logs.logPaths) {
          this.logs._sendTail(p);
        }
      }
    });

    this.conn.socket.on('agent:logs_updated', ({ logs }) => {
      if (!Array.isArray(logs)) return;

      // har path validate karo — koi bhi unsafe ho toh poori update reject
      const safeLogs = logs.filter(isSafeLogPath);
      if (safeLogs.length !== logs.length) {
        console.warn(`[agent] Dropped ${logs.length - safeLogs.length} unsafe log path(s) from server update`);
      }

      store.set('logs', safeLogs);
      this.logs.stop();
      this.logs = new LogWatcher({ connection: this.conn, logPaths: safeLogs });
      if (this._active) this.logs.start();
    });

    // Start watching the application path for git pulls or package.json updates
    this._startAppWatcher(cfg);

    process.on('SIGTERM', () => this._shutdown('SIGTERM'));
    process.on('SIGINT',  () => this._shutdown('SIGINT'));
  }

  _startAppWatcher(cfg) {
    if (!cfg.appPath) return;

    try {
      const resolvedPath = path.resolve(cfg.appPath);
      const gitHeadPath  = path.join(resolvedPath, '.git', 'HEAD');
      const gitIndex     = path.join(resolvedPath, '.git', 'index');
      const pkgJsonPath  = path.join(resolvedPath, 'package.json');

      const filesToWatch = [];
      if (fs.existsSync(gitHeadPath)) filesToWatch.push(gitHeadPath);
      if (fs.existsSync(gitIndex)) filesToWatch.push(gitIndex);
      if (fs.existsSync(pkgJsonPath)) filesToWatch.push(pkgJsonPath);

      if (filesToWatch.length === 0) return;

      console.log(`[agent] Watching application path for version changes: ${resolvedPath}`);
      const watcher = chokidar.watch(filesToWatch, {
        persistent: true,
        ignoreInitial: true,
      });

      let debounceTimeout = null;
      watcher.on('change', (filePath) => {
        console.log(`[agent] Detected app file change: ${filePath}. Recalculating version...`);
        if (debounceTimeout) clearTimeout(debounceTimeout);
        debounceTimeout = setTimeout(() => {
          const newVersion = Connection.getDeployedAppVersion(cfg.appPath);
          console.log(`[agent] Reporting updated app version: ${newVersion}`);
          this.conn.emit('agent:meta_update', { appVersion: newVersion });
        }, 2000);
      });

      this._appWatcher = watcher;
    } catch (err) {
      console.warn(`[agent] Failed to initialize application path watcher: ${err.message}`);
    }
  }

  _onReady(role, roomId) {
    if (this._active) {
      console.log(`[agent] Reconnected. Role: ${role}`);
      this.nodeManager.register();
      if (this.serverSystem) { this.serverSystem.heartbeat(); this.serverSystem.reconcile(); }
      return;
    }
    this._active = true;
    console.log(`[agent] Active! Role: ${role} | Room: ${roomId}`);
    this.metrics.start();
    this.logs.start();
    this.shell.start();
    // K8s: Node join karo cluster mein
    this.nodeManager.register();
    this.nodeManager.startHeartbeat();
    this.orchestrator.startReconcileLoop();
    if (this.serverSystem) this.serverSystem.start();
  }

  _onDisconnect(reason) {
    this.shell.killAll();
    // K8s: Node offline — mark NotReady
    this.nodeManager.markNotReady(`Disconnected: ${reason}`);
  }

  _onRoleUpdate({ role }) {
    if (!this.conn.hasRole('shell')) {
      this.shell.killAll();
    }
  }

  _shutdown(signal) {
    console.log(`[agent] ${signal} received — shutting down`);
    this.metrics.stop();
    this.logs.stop();
    this.shell.killAll();
    // K8s: Graceful node leave & orchestrator cleanup
    this.orchestrator.stop();
    this.nodeManager.deregister();
    if (this._appWatcher) {
      try {
        this._appWatcher.close();
      } catch (e) {}
    }
    this.conn.socket?.disconnect();
    process.exit(0);
  }
}

module.exports = Agent;