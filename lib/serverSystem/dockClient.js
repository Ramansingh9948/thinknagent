'use strict';

/**
 * dockClient — talks to the local dock daemon (ThinkNCollab container engine)
 * over its Unix socket. dock speaks the TNC Engine API.
 *
 * Socket: $TNC_DOCK_SOCKET or ~/.tnc/dock/dock.sock (dock runs as root on servers).
 */

const http = require('http');
const os   = require('os');
const path = require('path');

const DEFAULT_SOCKET = process.env.TNC_DOCK_SOCKET || path.join(os.homedir(), '.tnc', 'dock', 'dock.sock');

class DockClient {
  constructor({ socketPath = DEFAULT_SOCKET } = {}) {
    this.socketPath = socketPath;
  }

  request(method, urlPath, body = null, { timeout = 60000, raw = false } = {}) {
    return new Promise((resolve, reject) => {
      const payload = body == null ? null : JSON.stringify(body);
      const req = http.request({
        socketPath: this.socketPath, method, path: urlPath, timeout,
        headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {},
      }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data = text;
          if (!raw && (res.headers['content-type'] || '').includes('application/json') && text) {
            try { data = JSON.parse(text); } catch (_) { /* streamed JSON lines */ }
          }
          resolve({ status: res.statusCode, body: data });
        });
      });
      req.on('timeout', () => req.destroy(new Error(`dock request timed out: ${method} ${urlPath}`)));
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async call(method, urlPath, body, opts) {
    const r = await this.request(method, urlPath, body, opts);
    if (r.status >= 400) {
      const msg = typeof r.body === 'object' ? r.body.message : r.body;
      const err = new Error(`${method} ${urlPath}: ${msg || `HTTP ${r.status}`}`);
      err.status = r.status;
      throw err;
    }
    return r.body;
  }

  async ping() {
    try {
      const r = await this.request('GET', '/_ping', null, { timeout: 2000 });
      return r.status === 200;
    } catch (_) {
      return false;
    }
  }

  version() { return this.call('GET', '/version'); }

  listManaged(nodeId) {
    const filters = encodeURIComponent(JSON.stringify({ label: ['tnc.managed=serverSystem', `tnc.node=${nodeId}`] }));
    return this.call('GET', `/containers/json?all=1&filters=${filters}`);
  }

  inspect(id) { return this.call('GET', `/containers/${encodeURIComponent(id)}/json`); }

  async ensureImage(image) {
    const r = await this.request('GET', `/images/${encodeURIComponent(image)}/json`);
    if (r.status === 200) return;
    const at = image.lastIndexOf(':');
    const slash = image.lastIndexOf('/');
    const [from, tag] = at > slash ? [image.slice(0, at), image.slice(at + 1)] : [image, 'latest'];
    const pull = await this.request('POST', `/images/create?fromImage=${encodeURIComponent(from)}&tag=${encodeURIComponent(tag)}`, null, { timeout: 600000, raw: true });
    if (pull.status >= 400) throw new Error(`pull ${image}: ${pull.body}`);
    const errLine = String(pull.body).split('\n').find(l => l.includes('"error"'));
    if (errLine) throw new Error(`pull ${image}: ${JSON.parse(errLine).error}`);
  }

  async ensureNetwork(name, labels = {}) {
    const r = await this.request('GET', `/networks/${encodeURIComponent(name)}`);
    if (r.status === 200) return;
    await this.call('POST', '/networks/create', { Name: name, Driver: 'bridge', Labels: labels });
  }

  async create(name, body) {
    return this.call('POST', `/containers/create?name=${encodeURIComponent(name)}`, body);
  }

  start(id) { return this.call('POST', `/containers/${encodeURIComponent(id)}/start`); }

  async remove(id) {
    const r = await this.request('DELETE', `/containers/${encodeURIComponent(id)}?force=1`, null, { timeout: 60000 });
    if (r.status >= 400 && r.status !== 404) throw new Error(`remove ${id}: HTTP ${r.status}`);
  }
}

module.exports = { DockClient, DEFAULT_SOCKET };
