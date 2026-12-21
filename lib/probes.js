'use strict';

const http    = require('http');
const https   = require('https');
const net     = require('net');
const { exec } = require('child_process');

/**
 * ProbeRunner — K8s-style Liveness & Readiness Health Probes
 *
 * Supported probe types:
 *  - httpGet   : GET <path> on <port>, expect 2xx
 *  - tcpSocket : TCP connect to <port>
 *  - exec      : Run command inside host, check exit code 0
 */
class ProbeRunner {
  constructor() {
    // Map of probeId → { timer, consecutiveFails, consecutivePasses }
    this._active = new Map();
  }

  // ─── Start probing a container ────────────────────────────────────────────
  /**
   * @param {object} opts
   * @param {string}   opts.podName
   * @param {string}   opts.probeType       - 'liveness' | 'readiness'
   * @param {object}   opts.probe           - probe spec (httpGet | tcpSocket | exec)
   * @param {number}  [opts.initialDelaySec]  default 0
   * @param {number}  [opts.intervalSec]      default 10
   * @param {number}  [opts.timeoutSec]       default 3
   * @param {number}  [opts.successThreshold] default 1
   * @param {number}  [opts.failureThreshold] default 3
   * @param {Function} opts.onFail   - called when failureThreshold hit
   * @param {Function} opts.onReady  - called when successThreshold hit (readiness)
   */
  start(opts) {
    const {
      podName,
      probeType,
      probe,
      initialDelaySec    = 0,
      intervalSec        = 10,
      timeoutSec         = 3,
      successThreshold   = 1,
      failureThreshold   = 3,
      onFail,
      onReady,
    } = opts;

    const key = `${podName}:${probeType}`;
    this.stop(key); // Stop any existing probe for this key

    const state = { consecutiveFails: 0, consecutivePasses: 0 };

    const run = async () => {
      let ok = false;
      try {
        ok = await this._runProbe(probe, timeoutSec * 1000);
      } catch (_) {
        ok = false;
      }

      if (ok) {
        state.consecutiveFails = 0;
        state.consecutivePasses++;
        if (state.consecutivePasses >= successThreshold) {
          onReady?.({ podName, probeType });
        }
      } else {
        state.consecutivePasses = 0;
        state.consecutiveFails++;
        console.warn(`[probe] ${key} failed (${state.consecutiveFails}/${failureThreshold})`);
        if (state.consecutiveFails >= failureThreshold) {
          onFail?.({ podName, probeType, consecutiveFails: state.consecutiveFails });
          state.consecutiveFails = 0; // Reset so it doesn't fire every tick
        }
      }
    };

    const startTimer = () => {
      const timer = setInterval(run, intervalSec * 1000);
      this._active.set(key, { timer, state });
    };

    if (initialDelaySec > 0) {
      setTimeout(startTimer, initialDelaySec * 1000);
    } else {
      startTimer();
      // Run immediately on start (after one tick to let container boot)
      setTimeout(run, 500);
    }

    console.log(`[probe] Started ${key} probe (interval: ${intervalSec}s, failThreshold: ${failureThreshold})`);
  }

  // ─── Stop a specific probe ────────────────────────────────────────────────
  stop(key) {
    const entry = this._active.get(key);
    if (entry) {
      clearInterval(entry.timer);
      this._active.delete(key);
    }
  }

  // ─── Stop all probes for a pod ────────────────────────────────────────────
  stopPod(podName) {
    for (const type of ['liveness', 'readiness']) {
      this.stop(`${podName}:${type}`);
    }
  }

  // ─── Stop all active probes ───────────────────────────────────────────────
  stopAll() {
    for (const [key, entry] of this._active) {
      clearInterval(entry.timer);
    }
    this._active.clear();
    console.log('[probe] All probes stopped.');
  }

  // ─── Internal: run a single probe check ───────────────────────────────────
  _runProbe(probe, timeoutMs) {
    if (probe.httpGet)   return this._httpProbe(probe.httpGet, timeoutMs);
    if (probe.tcpSocket) return this._tcpProbe(probe.tcpSocket, timeoutMs);
    if (probe.exec)      return this._execProbe(probe.exec, timeoutMs);
    return Promise.resolve(false); // Unknown probe type → fail closed
  }

  // ─── HTTP GET Probe ───────────────────────────────────────────────────────
  _httpProbe({ path = '/', port, host = '127.0.0.1', scheme = 'http' }, timeoutMs) {
    return new Promise((resolve) => {
      const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
      const safePort = parseInt(port, 10);
      if (!ALLOWED_HOSTS.has(String(host).toLowerCase()) || !Number.isInteger(safePort) || safePort < 1 || safePort > 65535) {
        return resolve(false);
      }
      if (typeof path !== 'string' || !path.startsWith('/')) {
        return resolve(false);
      }
      const lib = scheme === 'https' ? https : http;
      const url = `${scheme === 'https' ? 'https' : 'http'}://${host}:${safePort}${path}`;
      const req = lib.get(url, { timeout: timeoutMs }, (res) => {
        resolve(res.statusCode >= 200 && res.statusCode < 400);
        res.resume(); // Drain response body
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => { req.destroy(); resolve(false); });
    });
  }

  // ─── TCP Socket Probe ─────────────────────────────────────────────────────
  _tcpProbe({ port, host = '127.0.0.1' }, timeoutMs) {
    return new Promise((resolve) => {
      const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
      const safePort = parseInt(port, 10);
      if (!ALLOWED_HOSTS.has(String(host).toLowerCase()) || !Number.isInteger(safePort) || safePort < 1 || safePort > 65535) {
        return resolve(false);
      }
      const sock = new net.Socket();
      sock.setTimeout(timeoutMs);
      sock.connect(safePort, host, () => { sock.destroy(); resolve(true); });
      sock.on('error', () => resolve(false));
      sock.on('timeout', () => { sock.destroy(); resolve(false); });
    });
  }

  // ─── Exec Probe (disabled by default for host safety) ─────────────────────
  _execProbe({ command }, timeoutMs) {
    if (process.env.THINKNAGENT_ALLOW_HOST_EXEC !== '1') {
      console.warn('[probe] Blocked host exec probe (set THINKNAGENT_ALLOW_HOST_EXEC=1 to explicitly enable).');
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      exec(command, { timeout: timeoutMs }, (err) => resolve(!err));
    });
  }
}

module.exports = ProbeRunner;
