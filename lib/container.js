'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, spawn } = require('child_process');
const crypto = require('crypto');
const capabilities = require('./capabilities');
const audit = require('./audit');

// Strict input validators to prevent command/argument injection
const SAFE_ID_RE   = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const SAFE_IMG_RE  = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/;
const SAFE_PORT_RE = /^[0-9]{1,5}(:[0-9]{1,5})?(\/(tcp|udp))?$/;
const SAFE_MEM_RE  = /^[0-9]+[bBkKmMgG]?$/;
const SAFE_ENVK_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BLOCKED_MOUNT_ROOTS = new Set(['/', '/etc', '/root', '/proc', '/sys', '/dev', '/boot', '/var/run', '/run']);

function assertSafeId(value, label) {
  const s = String(value || '');
  if (!SAFE_ID_RE.test(s)) {
    throw new Error(`Invalid ${label}: contains disallowed characters`);
  }
  return s;
}

function assertSafeImage(value) {
  const s = String(value || '');
  if (!SAFE_IMG_RE.test(s)) {
    throw new Error(`Invalid container image name`);
  }
  return s;
}

function assertSafeVolume(spec) {
  const s = String(spec || '');
  if (!s || s.includes('..') || s.includes('\0')) {
    throw new Error(`Unsafe volume specification rejected`);
  }
  const hostPart = s.split(':')[0];
  if (hostPart.startsWith('/')) {
    const normalized = path.posix.normalize(hostPart);
    if (BLOCKED_MOUNT_ROOTS.has(normalized) || normalized.includes('docker.sock') || normalized.includes('containerd.sock') || normalized.includes('dock.sock')) {
      throw new Error(`Blocked sensitive host mount: ${normalized}`);
    }
  }
  return s;
}

function runBin(bin, args, opts = {}) {
  return execFileSync(bin, args, {
    encoding: 'utf8',
    shell: false,
    ...opts,
  });
}

const KNOWN_CONTAINERD_SOCKETS = [
  '/run/containerd/containerd.sock',
  '/var/run/containerd/containerd.sock',
  '/var/run/docker/containerd/containerd.sock',
  process.env.CONTAINERD_ADDRESS || ''
].filter(Boolean);

class ContainerEngine {
  constructor() {
    this.runtime = this._detectRuntime();
  }

  // ─── 1. Runtime Detection ──────────────────────────────────────────────────
  _detectRuntime() {
    const isLinux = process.platform === 'linux';
    const isDarwin = process.platform === 'darwin';

    // Find active socket
    let activeSocket = null;
    for (const sock of KNOWN_CONTAINERD_SOCKETS) {
      try {
        if (fs.existsSync(sock)) {
          activeSocket = sock;
          break;
        }
      } catch (_) {}
    }

    // Check CLI tools in PATH (priority: native OCI > containerd > docker)
    const crunEmbedded = path.join(os.homedir(), '.thinknagent', 'bin', 'crun');
    const hasCrun    = this._hasBinary('crun') || fs.existsSync(crunEmbedded);
    const hasRunc    = this._hasBinary('runc');
    const hasNerdctl = this._hasBinary('nerdctl');
    const hasCtr     = this._hasBinary('ctr');
    const hasThinknsh= this._hasBinary('thinknsh');
    const hasDocker  = this._hasBinary('docker');
    const hasCrictl  = this._hasBinary('crictl');

    let cliTool = null;
    let crunPath = null;
    if (fs.existsSync(crunEmbedded)) {
      crunPath = crunEmbedded;
      cliTool = 'crun';
    } else if (hasCrun) {
      cliTool = 'crun';
    } else if (hasRunc) {
      cliTool = 'runc';
    } else if (hasNerdctl) {
      cliTool = 'nerdctl';
    } else if (hasCtr) {
      cliTool = 'ctr';
    } else if (hasThinknsh) {
      cliTool = 'thinknsh';
    } else if (hasDocker) {
      cliTool = 'docker';
    } else if (hasCrictl) {
      cliTool = 'crictl';
    }

    let version = 'unknown';
    if (cliTool) {
      try {
        const bin = crunPath || cliTool;
        const out = runBin(bin, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).trim();
        version = out.split('\n')[0] || 'installed';
      } catch (_) {}
    }

    return {
      active: Boolean(activeSocket || cliTool),
      hasSocket: Boolean(activeSocket),
      socketPath: activeSocket,
      cliTool: cliTool || 'none',
      crunPath: crunPath || (hasCrun ? 'crun' : null),
      isOCINative: Boolean(hasCrun || hasRunc),
      isContainerdNative: Boolean(activeSocket || hasNerdctl || hasCtr),
      version,
      platform: process.platform,
      arch: os.arch()
    };
  }

  _hasBinary(bin) {
    try {
      runBin('which', [bin], { stdio: 'ignore', timeout: 1500 });
      return true;
    } catch (_) {
      return false;
    }
  }

  getRuntimeInfo() {
    this.runtime = this._detectRuntime();
    return this.runtime;
  }

  // ─── 2. List Containers ────────────────────────────────────────────────────
  async listContainers(options = {}) {
    const info = this.getRuntimeInfo();
    if (!info.active) {
      return { success: false, error: 'No active container runtime or containerd socket detected on host.', containers: [] };
    }

    const namespace = assertSafeId(options.namespace || 'default', 'namespace');

    try {
      if (info.cliTool === 'nerdctl') {
        const out = runBin('nerdctl', ['--namespace', namespace, 'ps', '-a', '--format', '{{json .}}'], {
          stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000
        }).trim();
        const containers = out.split('\n').filter(Boolean).map(line => {
          try {
            const raw = JSON.parse(line);
            return {
              id: raw.ID || raw.Id,
              name: (raw.Names || raw.Name || '').replace(/^\//, ''),
              image: raw.Image,
              status: raw.Status || raw.State,
              ports: raw.Ports || '',
              createdAt: raw.CreatedAt || raw.Created,
              runtime: 'nerdctl/containerd'
            };
          } catch (_) { return null; }
        }).filter(Boolean);
        return { success: true, containers, runtime: 'nerdctl' };
      }

      if (info.cliTool === 'docker') {
        const out = runBin('docker', ['ps', '-a', '--format', '{{json .}}'], {
          stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000
        }).trim();
        const containers = out.split('\n').filter(Boolean).map(line => {
          try {
            const raw = JSON.parse(line);
            return {
              id: raw.ID,
              name: raw.Names,
              image: raw.Image,
              status: raw.Status,
              ports: raw.Ports,
              createdAt: raw.CreatedAt,
              runtime: 'docker/containerd'
            };
          } catch (_) { return null; }
        }).filter(Boolean);
        return { success: true, containers, runtime: 'docker' };
      }

      if (info.cliTool === 'ctr') {
        const out = runBin('ctr', ['--namespace', namespace, 'containers', 'list', '-q'], {
          stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000
        }).trim();
        const containerIds = out.split('\n').filter(Boolean);
        const containers = containerIds.map(id => ({
          id,
          name: id,
          image: 'containerd-task',
          status: 'running',
          runtime: 'ctr/containerd'
        }));
        return { success: true, containers, runtime: 'ctr' };
      }

      if (info.cliTool === 'thinknsh') {
        const out = runBin('thinknsh', ['ps', '--json'], {
          stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000
        }).trim() || '[]';
        try {
          const list = JSON.parse(out);
          const containers = (Array.isArray(list) ? list : []).map(c => ({
            id: c.id || c.name,
            name: c.name || c.id,
            image: c.image || 'native',
            status: c.state || 'running',
            ports: c.hostPort ? `${c.hostPort}->${c.containerPort || c.hostPort}` : '',
            createdAt: c.createdAt,
            runtime: 'thinknsh/zero-vm'
          }));
          return { success: true, containers, runtime: 'thinknsh' };
        } catch (_) {}
      }

      if (info.cliTool === 'crun' || info.cliTool === 'runc') {
        const bin = info.crunPath || info.cliTool;
        const out = runBin(bin, ['list'], {
          stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000
        }).trim();
        const lines = out.split('\n').slice(1).filter(Boolean);
        const containers = lines.map(line => {
          const parts = line.trim().split(/\s+/);
          return {
            id: parts[0] || 'unknown',
            name: parts[0] || 'unknown',
            image: 'oci-bundle',
            status: parts[1] || 'running',
            ports: '',
            createdAt: parts[3] || '',
            runtime: `${info.cliTool}/oci-native`
          };
        });
        return { success: true, containers, runtime: info.cliTool };
      }

      return { success: true, containers: [], runtime: info.cliTool };
    } catch (err) {
      return { success: false, error: err.message, containers: [] };
    }
  }

  // ─── 3. Run Container ──────────────────────────────────────────────────────
  async runContainer(options = {}) {
    const info = this.getRuntimeInfo();
    if (!info.active) {
      throw new Error('No active container runtime, OCI engine, or containerd socket detected on host.');
    }

    const {
      image,
      name = `tnc-${Date.now().toString(36)}`,
      ports = [],
      env = {},
      detach = true,
      cmd = '',
      volumes = [],
      memory = null,
      namespace = 'default'
    } = options;

    if (!image) throw new Error('Container image name is required.');
    const safeImage = assertSafeImage(image);
    if (!capabilities.isImageAllowed(safeImage)) {
      throw new Error(`Container image registry not in local allowedRegistries: ${safeImage}`);
    }
    const safeName = assertSafeId(name, 'container name');
    const safeNamespace = assertSafeId(namespace, 'namespace');

    // Build validated port arguments
    const portArgs = (Array.isArray(ports) ? ports : [ports]).filter(Boolean).flatMap(p => {
      const s = String(p);
      if (!SAFE_PORT_RE.test(s)) throw new Error(`Invalid port mapping: ${s}`);
      return ['-p', s];
    });

    // Build validated env arguments
    const envArgs = Object.entries(env || {}).flatMap(([k, v]) => {
      if (!SAFE_ENVK_RE.test(k)) throw new Error(`Invalid env var key: ${k}`);
      return ['-e', `${k}=${String(v)}`];
    });

    // Build validated volume arguments
    const volArgs = (Array.isArray(volumes) ? volumes : [volumes]).filter(Boolean).flatMap(v => ['-v', assertSafeVolume(v)]);

    // Validated memory limit
    let memArgs = [];
    if (memory) {
      const s = String(memory);
      if (!SAFE_MEM_RE.test(s)) throw new Error(`Invalid memory limit: ${s}`);
      memArgs = ['-m', s];
    }

    const cmdArgs = cmd ? (Array.isArray(cmd) ? cmd.map(String) : [String(cmd)]) : [];

    // Native Zero-Docker ThinkNCollab Shell Runner
    if (info.cliTool === 'thinknsh') {
      const args = [
        'run',
        '--image', safeImage,
        '--name', safeName,
        ...(detach ? ['--detach'] : []),
        ...portArgs,
        ...envArgs,
        ...volArgs,
        ...cmdArgs
      ];
      try {
        runBin('thinknsh', args, { timeout: 120000 });
        return {
          success: true,
          containerId: safeName,
          name: safeName,
          image: safeImage,
          tool: 'thinknsh',
          message: `Container [${safeName}] started via ThinkNCollab Zero-VM native engine`
        };
      } catch (err) {
        throw new Error(`Failed to start via thinknsh: ${err.message}`);
      }
    }

    const tool = info.cliTool === 'nerdctl' ? 'nerdctl' : (info.cliTool === 'docker' ? 'docker' : null);

    if (tool) {
      const args = [
        ...(tool === 'nerdctl' ? ['--namespace', safeNamespace] : []),
        'run',
        ...(detach ? ['-d'] : []),
        '--name', safeName,
        ...portArgs,
        ...envArgs,
        ...volArgs,
        ...memArgs,
        safeImage,
        ...cmdArgs
      ];

      try {
        const output = runBin(tool, args, { timeout: 120000 }).trim();
        return {
          success: true,
          containerId: output.slice(0, 12) || safeName,
          name: safeName,
          image: safeImage,
          tool,
          message: `Container [${safeName}] started via ${tool} (${info.isContainerdNative ? 'containerd' : 'runtime'})`
        };
      } catch (err) {
        throw new Error(`Failed to start container with ${tool}: ${err.message}`);
      }
    }

    // Direct CTR fallback (containerd built-in)
    if (info.cliTool === 'ctr') {
      try {
        runBin('ctr', ['--namespace', safeNamespace, 'images', 'pull', safeImage], { stdio: 'ignore', timeout: 120000 });
        runBin('ctr', ['--namespace', safeNamespace, 'run', '-d', safeImage, safeName], { stdio: 'ignore', timeout: 15000 });
        return {
          success: true,
          containerId: safeName,
          name: safeName,
          image: safeImage,
          tool: 'ctr',
          message: `Container [${safeName}] started via native containerd ctr CLI`
        };
      } catch (err) {
        throw new Error(`ctr containerd execution failed: ${err.message}`);
      }
    }

    // Direct OCI Runtime execution (crun / runc)
    if (info.cliTool === 'crun' || info.cliTool === 'runc') {
      const bin = info.crunPath || info.cliTool;
      try {
        const bundleDir = path.join(os.homedir(), '.thinknagent', 'bundles', safeName);
        fs.mkdirSync(bundleDir, { recursive: true, mode: 0o700 });
        runBin(bin, ['run', '--bundle', bundleDir, safeName], { stdio: 'pipe', timeout: 15000 });
        return {
          success: true,
          containerId: safeName,
          name: safeName,
          image: safeImage,
          tool: info.cliTool,
          message: `Container [${safeName}] started via OCI native ${info.cliTool}`
        };
      } catch (err) {
        throw new Error(`${info.cliTool} execution failed: ${err.message}`);
      }
    }

    throw new Error('No supported CLI runner found for container execution.');
  }

  // ─── 4. Stop Container ─────────────────────────────────────────────────────
  async stopContainer(containerId, options = {}) {
    const info = this.getRuntimeInfo();
    const safeId = assertSafeId(containerId, 'containerId');
    const safeNamespace = assertSafeId(options.namespace || 'default', 'namespace');
    const tool = info.cliTool;

    if (tool === 'thinknsh') {
      try {
        runBin('thinknsh', ['sandbox', 'stop', safeId], { stdio: 'ignore', timeout: 15000 });
        return { success: true, message: `Container ${safeId} stopped via thinknsh.` };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }

    if (tool === 'crun' || tool === 'runc') {
      const bin = info.crunPath || tool;
      try {
        try {
          runBin(bin, ['kill', safeId, 'SIGTERM'], { stdio: 'ignore', timeout: 10000 });
        } catch (_) {
          runBin(bin, ['delete', '--force', safeId], { stdio: 'ignore', timeout: 10000 });
        }
        return { success: true, message: `Container ${safeId} stopped via ${tool}.` };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }

    if (tool === 'nerdctl' || tool === 'docker') {
      try {
        const args = tool === 'nerdctl' ? ['--namespace', safeNamespace, 'stop', safeId] : ['stop', safeId];
        runBin(tool, args, { stdio: 'ignore', timeout: 15000 });
        return { success: true, message: `Container ${safeId} stopped.` };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }

    if (tool === 'ctr') {
      try {
        runBin('ctr', ['--namespace', safeNamespace, 'tasks', 'kill', '-s', 'SIGTERM', safeId], { stdio: 'ignore', timeout: 10000 });
        return { success: true, message: `Container task ${safeId} killed.` };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }

    return { success: false, error: 'No compatible container runtime found.' };
  }

  // ─── 5. Container Logs ─────────────────────────────────────────────────────
  getLogs(containerId, options = {}) {
    const info = this.getRuntimeInfo();
    const safeId = assertSafeId(containerId, 'containerId');
    const lines = Math.min(10000, Math.max(1, parseInt(options.lines, 10) || 100));
    const tool = info.cliTool === 'nerdctl' ? 'nerdctl' : (info.cliTool === 'docker' ? 'docker' : null);

    if (tool) {
      try {
        const logs = runBin(tool, ['logs', '--tail', String(lines), safeId], {
          stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000
        });
        return { success: true, logs };
      } catch (err) {
        return { success: false, error: err.message, logs: '' };
      }
    }

    return { success: false, error: 'Logs streaming requires nerdctl or docker CLI tool.', logs: '' };
  }

  // ─── 6. Auto-Install Containerd or crun on Host ────────────────────────────
  static async installCrun({ expectedSha256 = null } = {}) {
    if (process.platform !== 'linux') {
      throw new Error('Static crun binary download is supported on Linux systems (amd64 / arm64).');
    }
    const https = require('https');
    const ALLOWED_HOSTS = new Set(['github.com', 'objects.githubusercontent.com']);
    const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
    const crunVersion = '1.14.4';
    const crunUrl = `https://github.com/containers/crun/releases/download/${crunVersion}/crun-${crunVersion}-linux-${arch}`;
    const targetDir = path.join(os.homedir(), '.thinknagent', 'bin');
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    const targetBin = path.join(targetDir, 'crun');
    const tmpBin = `${targetBin}.download.${process.pid}`;

    if (!expectedSha256 || !/^[a-f0-9]{64}$/i.test(expectedSha256)) {
      throw new Error('Refusing to install crun binary without a valid expectedSha256 checksum.');
    }

    console.log(`[crun] Downloading static OCI runtime from ${crunUrl}...`);
    return new Promise((resolve, reject) => {
      const cleanup = () => { try { fs.unlinkSync(tmpBin); } catch (_) {} };
      const follow = (curUrl, redirectsLeft = 5) => {
        if (redirectsLeft < 0) return reject(new Error('Too many redirects while downloading crun'));
        let parsed;
        try { parsed = new URL(curUrl); } catch (e) { return reject(e); }
        if (parsed.protocol !== 'https:' || !ALLOWED_HOSTS.has(parsed.hostname)) {
          return reject(new Error(`Blocked untrusted download host: ${parsed.hostname}`));
        }
        https.get(parsed, (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            return follow(new URL(res.headers.location, parsed).href, redirectsLeft - 1);
          }
          if (res.statusCode !== 200) {
            return reject(new Error(`Failed to download crun: HTTP ${res.statusCode}`));
          }
          const hash = crypto.createHash('sha256');
          const fileStream = fs.createWriteStream(tmpBin, { mode: 0o700 });
          res.on('data', chunk => hash.update(chunk));
          res.pipe(fileStream);
          fileStream.on('finish', () => {
            fileStream.close();
            const digest = hash.digest('hex').toLowerCase();
            if (digest !== expectedSha256.toLowerCase()) {
              cleanup();
              return reject(new Error(`SHA-256 mismatch for crun binary (expected ${expectedSha256}, got ${digest})`));
            }
            fs.renameSync(tmpBin, targetBin);
            fs.chmodSync(targetBin, 0o755);
            console.log(`[crun] Verified and installed embedded OCI runtime to ${targetBin}!`);
            resolve({ success: true, path: targetBin });
          });
          fileStream.on('error', (err) => { cleanup(); reject(err); });
        }).on('error', (err) => { cleanup(); reject(err); });
      };
      follow(crunUrl);
    });
  }

  static installRuntime() {
    if (process.platform !== 'linux') {
      throw new Error('containerd native installation script is supported on Linux systems (Ubuntu/Debian/RHEL).');
    }

    console.log('[containerd] Auto-installing containerd service...');
    try {
      runBin('sudo', ['apt-get', 'update'], { stdio: 'inherit' });
      runBin('sudo', ['apt-get', 'install', '-y', 'containerd'], { stdio: 'inherit' });
      runBin('sudo', ['systemctl', 'enable', '--now', 'containerd'], { stdio: 'inherit' });
      console.log('[containerd] Successfully installed and started containerd service!');
      return { success: true, socket: '/run/containerd/containerd.sock' };
    } catch (e) {
      try {
        runBin('sudo', ['yum', 'install', '-y', 'containerd.io'], { stdio: 'inherit' });
        runBin('sudo', ['systemctl', 'enable', '--now', 'containerd'], { stdio: 'inherit' });
        return { success: true, socket: '/run/containerd/containerd.sock' };
      } catch (e2) {
        throw new Error(`Failed to install containerd: ${e2.message}`);
      }
    }
  }

  // ─── 7. Wire to WebSocket Bridge ──────────────────────────────────────────
  bindSocket(socket, connection = null) {
    if (!socket) return;
    const requireRole = (role) => {
      if (connection && typeof connection.hasRole === 'function' && !connection.hasRole(role)) {
        return false;
      }
      return true;
    };

    socket.on('agent:container:info', () => {
      if (!requireRole('monitor')) return;
      const info = this.getRuntimeInfo();
      socket.emit('agent:container:info_data', info);
    });

    socket.on('agent:container:list', async (data = {}) => {
      if (!requireRole('monitor')) return socket.emit('agent:container:list_data', { success: false, error: 'Insufficient role', containers: [] });
      try {
        const res = await this.listContainers(data);
        socket.emit('agent:container:list_data', res);
      } catch (err) {
        socket.emit('agent:container:list_data', { success: false, error: err.message, containers: [] });
      }
    });

    socket.on('agent:container:run', async (options = {}) => {
      if (!capabilities.isEnabled('containers')) {
        audit.log('container:run', 'denied', { image: options?.image, name: options?.name, reason: 'local_cap_disabled' });
        return socket.emit('agent:container:run_result', {
          success: false,
          error: 'Local capability disabled — run "thinknagent cap enable containers" on the server to allow remote container execution'
        });
      }
      if (!requireRole('admin')) {
        audit.log('container:run', 'denied', { image: options?.image, name: options?.name, reason: 'insufficient_role' });
        return socket.emit('agent:container:run_result', { success: false, error: 'Insufficient role — admin access required to run containers' });
      }
      try {
        const res = await this.runContainer(options);
        audit.log('container:run', res?.success ? 'ok' : 'error', { image: options?.image, name: res?.name || options?.name });
        socket.emit('agent:container:run_result', res);
      } catch (err) {
        audit.log('container:run', 'error', { image: options?.image, name: options?.name, error: err.message });
        socket.emit('agent:container:run_result', { success: false, error: err.message });
      }
    });

    socket.on('agent:container:stop', async ({ id, namespace } = {}) => {
      if (!capabilities.isEnabled('containers')) {
        audit.log('container:stop', 'denied', { id, reason: 'local_cap_disabled' });
        return socket.emit('agent:container:stop_result', {
          success: false,
          error: 'Local capability disabled — run "thinknagent cap enable containers" on the server'
        });
      }
      if (!requireRole('admin')) {
        audit.log('container:stop', 'denied', { id, reason: 'insufficient_role' });
        return socket.emit('agent:container:stop_result', { success: false, error: 'Insufficient role — admin access required to stop containers' });
      }
      try {
        const res = await this.stopContainer(id, { namespace });
        audit.log('container:stop', res?.success ? 'ok' : 'error', { id, namespace });
        socket.emit('agent:container:stop_result', res);
      } catch (err) {
        audit.log('container:stop', 'error', { id, error: err.message });
        socket.emit('agent:container:stop_result', { success: false, error: err.message });
      }
    });

    socket.on('agent:container:logs', ({ id, lines } = {}) => {
      if (!requireRole('monitor')) {
        return socket.emit('agent:container:logs_data', { id, success: false, error: 'Insufficient role', logs: '' });
      }
      try {
        const res = this.getLogs(id, { lines });
        socket.emit('agent:container:logs_data', { id, ...res });
      } catch (err) {
        socket.emit('agent:container:logs_data', { id, success: false, error: err.message, logs: '' });
      }
    });
  }
}

module.exports = ContainerEngine;
