'use strict';

/**
 * ServiceProxy — lets pods reach the services of their stack on ANY node.
 *
 * For every stack with pods on this node, the proxy listens on the stack
 * network's gateway address (a host interface) on each service port and
 * forwards connections to that service's pods: on this node or on other
 * nodes (node address + published port), round-robin, skipping endpoints
 * that refuse.
 *
 * Containers get "<service> <gateway>" in /etc/hosts as a fallback; dock lists
 * same-node peers first, so a local pod is used directly and the proxy only
 * carries traffic to pods elsewhere.
 *
 * Traffic to pods on other nodes goes through the mesh (mesh.js): TLS
 * between the two nodes, authenticated by their node keys.
 */

const net = require('net');

class ServiceProxy {
  constructor({ nodeId, log = console.log, connect = null }) {
    this.nodeId = nodeId;
    // (endpoint, hostPort) → socket or null; the mesh in production
    this.connect = connect || ((e, port) => net.connect(port, e.nodeAgentId === this.nodeId ? '127.0.0.1' : e.address));
    this.log = log;
    this.listeners = new Map();   // "gw:port" → { server, targets }
    this.rr = new Map();
    this.warned = new Set();
  }

  /*
    services: [{ stack, service, ports, endpoints: [{ nodeAgentId, address, ports }] }]
    gateways: Map(stack → gateway IP) for stacks that have pods on this node
  */
  async update(services, gateways) {
    const wanted = new Map();
    for (const s of services) {
      const gw = gateways.get(s.stack);
      if (!gw) continue;
      for (const port of s.ports) {
        const targets = s.endpoints
          .map(e => ({ endpoint: e, port: e.ports?.[port] }))
          .filter(t => t.port);
        wanted.set(`${gw}:${port}`, { gw, port, targets, name: `${s.stack}/${s.service}` });
      }
    }
    for (const [key, l] of this.listeners) {
      if (!wanted.has(key)) { l.server.close(); this.listeners.delete(key); }
    }
    for (const [key, w] of wanted) {
      const existing = this.listeners.get(key);
      if (existing) { existing.targets = w.targets; continue; }
      await this._listen(key, w);
    }
  }

  _listen(key, w) {
    return new Promise(resolve => {
      const entry = { targets: w.targets, server: null };
      entry.server = net.createServer(client => this._forward(key, entry, client));
      entry.server.once('error', err => {
        if (!this.warned.has(key)) this.log(`[service-proxy] cannot listen on ${key} for ${w.name}: ${err.message}`);
        this.warned.add(key);
        resolve();
      });
      entry.server.listen(w.port, w.gw, () => {
        this.listeners.set(key, entry);
        resolve();
      });
    });
  }

  _forward(key, entry, client) {
    const list = entry.targets;
    if (!list.length) return client.destroy();
    const start = (this.rr.get(key) || 0) % list.length;
    this.rr.set(key, start + 1);
    const order = [...list.slice(start), ...list.slice(0, start)];
    client.pause();
    const attempt = i => {
      if (i >= order.length) return client.destroy();
      const up = this.connect(order[i].endpoint, order[i].port);
      if (!up) return attempt(i + 1);
      up.once(up.encrypted ? 'secureConnect' : 'connect', () => {
        client.pipe(up).pipe(client);
        client.resume();
      });
      up.once('error', () => attempt(i + 1));
      client.on('error', () => up.destroy());
      up.on('close', () => client.destroy());
    };
    attempt(0);
  }

  close() {
    for (const l of this.listeners.values()) l.server.close();
    this.listeners.clear();
  }
}

module.exports = { ServiceProxy };
