'use strict';

/**
 * StateDB — Cluster State Store (etcd equivalent)
 *
 * K8s mein etcd hota hai — ek distributed key-value store jisme
 * cluster ka poora state (nodes, pods, deployments, events) store hota hai.
 *
 * Humara StateDB usi concept ka lightweight, file-backed version hai.
 *
 * Core concepts (K8s se liye):
 *  - Resources: har cheez ek "resource" hai — Node, Pod, Event, ConfigMap
 *  - Kind:      resource ka type  (e.g. 'Node', 'Pod')
 *  - Namespace: isolation boundary (e.g. 'default', 'kube-system')
 *  - Name:      resource ka unique name namespace ke andar
 *  - Key:       /<kind>/<namespace>/<name>  (etcd style path)
 *
 * Features:
 *  - In-memory read (fast) + file-backed persistence (crash-safe)
 *  - Watch system — koi bhi change hone par listeners notify honge
 *  - ResourceVersion — har update par version number badhta hai (optimistic locking)
 */

const fs   = require('fs');
const path = require('path');
const os   = require('os');

const DB_DIR  = path.join(os.homedir(), '.thinknagent', 'statedb');
const DB_FILE = path.join(DB_DIR, 'cluster.json');

class StateDB {
  constructor() {
    // In-memory store: Map< key, resource >
    this._store = new Map();

    // Watch listeners: Map< pattern, [callback, ...] >
    // pattern can be exact key or prefix like '/Node/'
    this._watchers = new Map();

    // Global resource version — increments on every write
    this._resourceVersion = 0;

    this._load();
  }

  // ─── Key Builder ─────────────────────────────────────────────────────────
  // K8s style: /kind/namespace/name
  static key(kind, namespace, name) {
    return `/${kind}/${namespace}/${name}`;
  }

  // ─── CRUD Operations ──────────────────────────────────────────────────────

  /**
   * get — ek resource fetch karo
   * @returns resource object ya null
   */
  get(kind, namespace, name) {
    return this._store.get(StateDB.key(kind, namespace, name)) ?? null;
  }

  /**
   * list — ek kind ke saare resources fetch karo (optionally filter by namespace)
   * @returns Array of resources
   */
  list(kind, namespace = null) {
    const prefix = namespace
      ? `/${kind}/${namespace}/`
      : `/${kind}/`;

    const results = [];
    for (const [k, v] of this._store) {
      if (k.startsWith(prefix)) results.push(v);
    }
    return results;
  }

  /**
   * apply — create ya update karo (K8s 'kubectl apply' jaisa)
   * Automatically resourceVersion aur timestamps set karta hai
   * @returns updated resource
   */
  apply(kind, namespace, name, spec) {
    const key      = StateDB.key(kind, namespace, name);
    const existing = this._store.get(key);
    this._resourceVersion++;

    const resource = {
      kind,
      metadata: {
        name,
        namespace,
        resourceVersion: this._resourceVersion,
        createdAt:  existing?.metadata?.createdAt ?? new Date().toISOString(),
        updatedAt:  new Date().toISOString(),
        ...(spec.metadata || {}),   // caller can pass extra metadata (labels, annotations)
        // Force these to be correct regardless of what caller passes:
        name,
        namespace,
        resourceVersion: this._resourceVersion,
      },
      spec:   spec.spec   ?? spec,   // caller can pass { spec: {...} } or flat object
      status: spec.status ?? existing?.status ?? {},
    };

    this._store.set(key, resource);
    this._persist();
    this._notify(key, 'MODIFIED', resource);
    return resource;
  }

  /**
   * patch — sirf status ya specific fields update karo
   * (K8s mein status subresource hota hai — spec alag, status alag)
   */
  patch(kind, namespace, name, patch) {
    const key      = StateDB.key(kind, namespace, name);
    const existing = this._store.get(key);
    if (!existing) return null;

    this._resourceVersion++;
    const updated = {
      ...existing,
      ...patch,
      metadata: {
        ...existing.metadata,
        ...(patch.metadata || {}),
        resourceVersion: this._resourceVersion,
        updatedAt: new Date().toISOString(),
      },
      status: {
        ...existing.status,
        ...(patch.status || {}),
      },
    };

    this._store.set(key, updated);
    this._persist();
    this._notify(key, 'MODIFIED', updated);
    return updated;
  }

  /**
   * delete — resource hata do
   */
  delete(kind, namespace, name) {
    const key      = StateDB.key(kind, namespace, name);
    const existing = this._store.get(key);
    if (!existing) return false;

    this._store.delete(key);
    this._persist();
    this._notify(key, 'DELETED', existing);
    return true;
  }

  // ─── Watch System ─────────────────────────────────────────────────────────
  // K8s mein kubectl get pods --watch jaisa — real-time change notifications

  /**
   * watch — kisi resource ya prefix ke changes sunno
   * @param {string} prefix  - e.g. '/Node/' ya '/Pod/default/'
   * @param {Function} cb    - called with (event, resource)
   *                           event = 'ADDED' | 'MODIFIED' | 'DELETED'
   * @returns unwatch function
   */
  watch(prefix, cb) {
    if (!this._watchers.has(prefix)) {
      this._watchers.set(prefix, []);
    }
    this._watchers.get(prefix).push(cb);

    // Immediately call with current state (like K8s list+watch pattern)
    for (const [k, v] of this._store) {
      if (k.startsWith(prefix)) cb('ADDED', v);
    }

    // Return unwatch function
    return () => {
      const list = this._watchers.get(prefix);
      if (list) {
        const idx = list.indexOf(cb);
        if (idx !== -1) list.splice(idx, 1);
      }
    };
  }

  _notify(key, event, resource) {
    for (const [prefix, cbs] of this._watchers) {
      if (key.startsWith(prefix) || key === prefix) {
        for (const cb of cbs) {
          try { cb(event, resource); } catch (_) {}
        }
      }
    }
  }

  // ─── Persistence ──────────────────────────────────────────────────────────

  _load() {
    try {
      if (!fs.existsSync(DB_FILE)) return;
      const raw = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      this._resourceVersion = raw._resourceVersion || 0;
      for (const [k, v] of Object.entries(raw.store || {})) {
        this._store.set(k, v);
      }
      console.log(`[statedb] Loaded ${this._store.size} resource(s) from disk (rv: ${this._resourceVersion})`);
    } catch (err) {
      console.warn(`[statedb] Could not load state: ${err.message}`);
    }
  }

  _persist() {
    try {
      fs.mkdirSync(DB_DIR, { recursive: true, mode: 0o700 });
      const data = {
        _resourceVersion: this._resourceVersion,
        store: Object.fromEntries(this._store),
      };
      // Atomic write: write to temp file then rename — prevents corruption on crash
      const tmp = DB_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, DB_FILE);
    } catch (err) {
      console.warn(`[statedb] Persist failed: ${err.message}`);
    }
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  /** Current global resource version */
  get resourceVersion() { return this._resourceVersion; }

  /** Total resource count */
  get size() { return this._store.size; }

  /** Dump all keys (for debugging) */
  keys() { return [...this._store.keys()]; }

  /** Wipe all state (for testing / reset) */
  flush() {
    this._store.clear();
    this._resourceVersion = 0;
    this._persist();
  }
}

// Singleton — poore process mein ek hi instance
module.exports = new StateDB();
