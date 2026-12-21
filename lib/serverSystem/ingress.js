'use strict';

/**
 * Ingress — HTTP/HTTPS entry point on every cluster node.
 *
 * Routes by Host header to the ready pods of a deployment, on this node or on
 * any other (via the node's address and the pod's published port), so DNS can
 * point at any node. Round-robin across endpoints, retries the next endpoint
 * when one refuses the connection, passes WebSocket upgrades through, sets
 * X-Forwarded-For/Proto/Host. HTTPS uses the TLS certificate from the room
 * secrets named in the deployment (SNI picks the certificate per host); hosts
 * with TLS get HTTP → HTTPS redirects.
 *
 * Automatic certificates (ACME / Let's Encrypt) are not implemented yet.
 */

const http  = require('http');
const https = require('https');
const tls   = require('tls');
const net   = require('net');

const HOP_HEADERS = ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer'];

class Ingress {
  constructor({ nodeId, httpPort = 80, httpsPort = 443, bind = '0.0.0.0', log = console.log, connect = null }) {
    this.nodeId = nodeId;
    // (endpoint, hostPort) → socket or null: pods on other nodes are reached through the mesh
    this.connect = connect || ((e, port) => net.connect(port, e.nodeAgentId === this.nodeId ? '127.0.0.1' : e.address));
    this.httpPort = httpPort;
    this.httpsPort = httpsPort;
    this.bind = bind;
    this.log = log;
    this.routes = new Map();     // host → { endpoints, port, tls }
    this.contexts = new Map();   // host → SecureContext
    this.rr = new Map();
    this.http = null;
    this.https = null;
  }

  /* routes: [{ host, port, tls: { cert, key } | null, endpoints: [{ nodeAgentId, address, ports }] }] */
  async update(routes = []) {
    this.routes = new Map(routes.map(r => [r.host, r]));
    this.contexts = new Map();
    for (const r of routes) {
      if (!r.tls) continue;
      try {
        this.contexts.set(r.host, tls.createSecureContext({ cert: r.tls.cert, key: r.tls.key }));
      } catch (err) {
        this.log(`[ingress] bad TLS certificate for ${r.host}: ${err.message}`);
      }
    }
    if (routes.length && !this.http) await this._listen();
    if (!routes.length && this.http) this.close();
  }

  _listen() {
    const handler = secure => (req, res) => this._handle(req, res, secure);
    const upgrade = secure => (req, socket, head) => this._upgrade(req, socket, head, secure);
    this.http = http.createServer(handler(false));
    this.http.on('upgrade', upgrade(false));
    this.https = https.createServer({
      minVersion: 'TLSv1.2',
      SNICallback: (servername, cb) => cb(null, this.contexts.get(String(servername).toLowerCase()) || null),
    }, handler(true));
    this.https.on('upgrade', upgrade(true));
    const listen = (srv, port) => new Promise(resolve => {
      srv.once('error', err => { this.log(`[ingress] cannot listen on ${port}: ${err.message}`); resolve(); });
      srv.listen(port, this.bind, () => { this.log(`[ingress] listening on ${this.bind}:${port}`); resolve(); });
    });
    return Promise.all([listen(this.http, this.httpPort), listen(this.https, this.httpsPort)]);
  }

  close() {
    this.http?.close();
    this.https?.close();
    this.http = this.https = null;
  }

  _route(req) {
    const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
    return { host, route: this.routes.get(host) };
  }

  // Endpoints in round-robin order; this node's pods are reached on 127.0.0.1, others through the mesh.
  _targets(route) {
    const list = route.endpoints
      .map(e => ({ endpoint: e, port: e.ports?.[route.port] }))
      .filter(t => t.port);
    if (!list.length) return [];
    const start = (this.rr.get(route.host) || 0) % list.length;
    this.rr.set(route.host, start + 1);
    return [...list.slice(start), ...list.slice(0, start)];
  }

  _forwardHeaders(req, secure) {
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP_HEADERS.includes(k)) headers[k] = v;
    const ip = req.socket.remoteAddress || '';
    headers['x-forwarded-for'] = ip;
    headers['x-forwarded-proto'] = secure ? 'https' : 'http';
    headers['x-forwarded-host'] = req.headers.host || '';
    return headers;
  }

  _handle(req, res, secure) {
    const { host, route } = this._route(req);
    if (!route) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end(`no route for host ${host}\n`); }
    if (!secure && this.contexts.has(host)) {
      const safePath = (typeof req.url === 'string' && req.url.startsWith('/') && !req.url.startsWith('//')) ? req.url : '/';
      res.writeHead(308, { location: `https://${host}${safePath}` });
      return res.end();
    }
    const targets = this._targets(route);
    const idempotent = ['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    const attempt = i => {
      if (i >= targets.length) {
        if (!res.headersSent) { res.writeHead(502, { 'content-type': 'text/plain' }); res.end(`no healthy backend for ${host}\n`); }
        return;
      }
      const t = targets[i];
      const sock = this.connect(t.endpoint, t.port);
      if (!sock) return attempt(i + 1);
      const up = http.request({ createConnection: () => sock, method: req.method, path: req.url, headers: this._forwardHeaders(req, secure) }, ur => {
        const headers = { ...ur.headers };
        for (const h of HOP_HEADERS) delete headers[h];
        res.writeHead(ur.statusCode, headers);
        ur.pipe(res);
      });
      up.on('error', err => {
        // retry the next pod when nothing was answered yet: always for idempotent
        // requests, and for any request if the connection was never established
        const notConnected = ['ECONNREFUSED', 'EHOSTUNREACH', 'ETIMEDOUT'].includes(err.code);
        if (!res.headersSent && (idempotent || notConnected)) return attempt(i + 1);
        res.destroy(err);
      });
      up.setTimeout(30000, () => up.destroy(Object.assign(new Error('upstream timeout'), { code: 'ETIMEDOUT' })));
      if (idempotent) up.end(); else req.pipe(up);
    };
    attempt(0);
  }

  _upgrade(req, socket, head, secure) {
    const { route } = this._route(req);
    const t = route && this._targets(route)[0];
    if (!t) { socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); return; }
    const up = this.connect(t.endpoint, t.port);
    if (!up) { socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); return; }
    up.once(up.encrypted ? 'secureConnect' : 'connect', () => {
      const headers = { ...this._forwardHeaders(req, secure), connection: 'Upgrade', upgrade: req.headers.upgrade };
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n` + Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n');
      if (head?.length) up.write(head);
      socket.pipe(up).pipe(socket);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  }
}

module.exports = { Ingress };
