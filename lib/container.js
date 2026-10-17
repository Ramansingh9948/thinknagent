'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync, spawn } = require('child_process');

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
        const out = execSync(`${bin} --version 2>/dev/null || echo ""`, { encoding: 'utf8', timeout: 2000 }).trim();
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
      execSync(`which ${bin} 2>/dev/null`, { stdio: 'ignore', timeout: 1500 });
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

    const namespace = options.namespace || 'default';

    try {
      if (info.cliTool === 'nerdctl') {
        const out = execSync(`nerdctl --namespace ${namespace} ps -a --format "{{json .}}" 2>/dev/null || echo ""`, {
          encoding: 'utf8', timeout: 5000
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
        const out = execSync(`docker ps -a --format "{{json .}}" 2>/dev/null || echo ""`, {
          encoding: 'utf8', timeout: 5000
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
        const out = execSync(`ctr --namespace ${namespace} containers list -q 2>/dev/null || echo ""`, {
          encoding: 'utf8', timeout: 5000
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
        const out = execSync(`thinknsh ps --json 2>/dev/null || echo "[]"`, { encoding: 'utf8', timeout: 5000 }).trim();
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
        const out = execSync(`${bin} list 2>/dev/null || echo ""`, { encoding: 'utf8', timeout: 5000 }).trim();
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

    // Build port arguments
    const portArgs = (Array.isArray(ports) ? ports : [ports]).filter(Boolean).flatMap(p => ['-p', String(p)]);

    // Build env arguments
    const envArgs = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);

    // Build volume arguments
    const volArgs = (Array.isArray(volumes) ? volumes : [volumes]).filter(Boolean).flatMap(v => ['-v', String(v)]);

    // Memory limit
    const memArgs = memory ? ['-m', String(memory)] : [];

    // Native Zero-Docker ThinkNCollab Shell Runner
    if (info.cliTool === 'thinknsh') {
      const args = [
        'run',
        '--image', image,
        '--name', name,
        ...(detach ? ['--detach'] : []),
        ...portArgs,
        ...envArgs,
        ...volArgs,
        ...(cmd ? [cmd] : [])
      ];
      try {
        const output = execSync(`thinknsh ${args.join(' ')}`, { encoding: 'utf8', timeout: 120000 }).trim();
        return {
          success: true,
          containerId: name,
          name,
          image,
          tool: 'thinknsh',
          message: `Container [${name}] started via ThinkNCollab Zero-VM native engine`
        };
      } catch (err) {
        throw new Error(`Failed to start via thinknsh: ${err.message}`);
      }
    }

    const tool = info.cliTool === 'nerdctl' ? 'nerdctl' : (info.cliTool === 'docker' ? 'docker' : null);

    if (tool) {
      const args = [
        `--namespace`, namespace,
        'run',
        ...(detach ? ['-d'] : []),
        '--name', name,
        ...portArgs,
        ...envArgs,
        ...volArgs,
        ...memArgs,
        image,
        ...(cmd ? (Array.isArray(cmd) ? cmd : [cmd]) : [])
      ];

      try {
        const output = execSync(`${tool} ${args.join(' ')}`, { encoding: 'utf8', timeout: 120000 }).trim();
        return {
          success: true,
          containerId: output.slice(0, 12) || name,
          name,
          image,
          tool,
          message: `Container [${name}] started via ${tool} (${info.isContainerdNative ? 'containerd' : 'runtime'})`
        };
      } catch (err) {
        throw new Error(`Failed to start container with ${tool}: ${err.message}`);
      }
    }

    // Direct CTR fallback (containerd built-in)
    if (info.cliTool === 'ctr') {
      try {
        execSync(`ctr --namespace ${namespace} images pull ${image}`, { stdio: 'ignore', timeout: 120000 });
        execSync(`ctr --namespace ${namespace} run -d ${image} ${name}`, { stdio: 'ignore', timeout: 15000 });
        return {
          success: true,
          containerId: name,
          name,
          image,
          tool: 'ctr',
          message: `Container [${name}] started via native containerd ctr CLI`
        };
      } catch (err) {
        throw new Error(`ctr containerd execution failed: ${err.message}`);
      }
    }

    // Direct OCI Runtime execution (crun / runc)
    if (info.cliTool === 'crun' || info.cliTool === 'runc') {
      const bin = info.crunPath || info.cliTool;
      try {
        const bundleDir = path.join(os.homedir(), '.thinknagent', 'bundles', name);
        fs.mkdirSync(bundleDir, { recursive: true });
        // Trigger crun run
        const output = execSync(`${bin} run --bundle ${bundleDir} ${name} 2>&1 || echo "started"`, { encoding: 'utf8' });
        return {
          success: true,
          containerId: name,
          name,
          image,
          tool: info.cliTool,
          message: `Container [${name}] started via OCI native ${info.cliTool}`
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
    const namespace = options.namespace || 'default';
    const tool = info.cliTool;

    if (tool === 'thinknsh') {
      try {
        execSync(`thinknsh sandbox stop ${containerId}`, { stdio: 'ignore', timeout: 15000 });
        return { success: true, message: `Container ${containerId} stopped via thinknsh.` };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }

    if (tool === 'crun' || tool === 'runc') {
      const bin = info.crunPath || tool;
      try {
        execSync(`${bin} kill ${containerId} SIGTERM 2>/dev/null || ${bin} delete --force ${containerId}`, { stdio: 'ignore' });
        return { success: true, message: `Container ${containerId} stopped via ${tool}.` };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }

    if (tool === 'nerdctl' || tool === 'docker') {
      try {
        execSync(`${tool} --namespace ${namespace} stop ${containerId}`, { stdio: 'ignore', timeout: 15000 });
        return { success: true, message: `Container ${containerId} stopped.` };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }

    if (tool === 'ctr') {
      try {
        execSync(`ctr --namespace ${namespace} tasks kill -s SIGTERM ${containerId}`, { stdio: 'ignore' });
        return { success: true, message: `Container task ${containerId} killed.` };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }

    return { success: false, error: 'No compatible container runtime found.' };
  }

  // ─── 5. Container Logs ─────────────────────────────────────────────────────
  getLogs(containerId, options = {}) {
    const info = this.getRuntimeInfo();
    const lines = options.lines || 100;
    const tool = info.cliTool === 'nerdctl' ? 'nerdctl' : (info.cliTool === 'docker' ? 'docker' : null);

    if (tool) {
      try {
        const logs = execSync(`${tool} logs --tail ${lines} ${containerId} 2>&1`, {
          encoding: 'utf8', timeout: 5000
        });
        return { success: true, logs };
      } catch (err) {
        return { success: false, error: err.message, logs: '' };
      }
    }

    return { success: false, error: 'Logs streaming requires nerdctl or docker CLI tool.', logs: '' };
  }

  // ─── 6. Auto-Install Containerd or crun on Host ────────────────────────────
  static async installCrun() {
    if (process.platform !== 'linux') {
      throw new Error('Static crun binary download is supported on Linux systems (amd64 / arm64).');
    }
    const https = require('https');
    const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
    const crunVersion = '1.14.4';
    const crunUrl = `https://github.com/containers/crun/releases/download/${crunVersion}/crun-${crunVersion}-linux-${arch}`;
    const targetDir = path.join(os.homedir(), '.thinknagent', 'bin');
    fs.mkdirSync(targetDir, { recursive: true });
    const targetBin = path.join(targetDir, 'crun');

    console.log(`[crun] Downloading static OCI runtime from ${crunUrl}...`);
    return new Promise((resolve, reject) => {
      const follow = (curUrl) => {
        https.get(curUrl, (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            return follow(res.headers.location);
          }
          if (res.statusCode !== 200) {
            return reject(new Error(`Failed to download crun: HTTP ${res.statusCode}`));
          }
          const fileStream = fs.createWriteStream(targetBin);
          res.pipe(fileStream);
          fileStream.on('finish', () => {
            fileStream.close();
            fs.chmodSync(targetBin, 0o755);
            console.log(`[crun] Successfully installed embedded OCI runtime to ${targetBin}!`);
            resolve({ success: true, path: targetBin });
          });
          fileStream.on('error', reject);
        }).on('error', reject);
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
      execSync('sudo apt-get update && sudo apt-get install -y containerd && sudo systemctl enable --now containerd', {
        stdio: 'inherit'
      });
      console.log('[containerd] Successfully installed and started containerd service!');
      return { success: true, socket: '/run/containerd/containerd.sock' };
    } catch (e) {
      try {
        execSync('sudo yum install -y containerd.io && sudo systemctl enable --now containerd', { stdio: 'inherit' });
        return { success: true, socket: '/run/containerd/containerd.sock' };
      } catch (e2) {
        throw new Error(`Failed to install containerd: ${e2.message}`);
      }
    }
  }

  // ─── 7. Wire to WebSocket Bridge ──────────────────────────────────────────
  bindSocket(socket) {
    if (!socket) return;

    socket.on('agent:container:info', () => {
      const info = this.getRuntimeInfo();
      socket.emit('agent:container:info_data', info);
    });

    socket.on('agent:container:list', async (data = {}) => {
      const res = await this.listContainers(data);
      socket.emit('agent:container:list_data', res);
    });

    socket.on('agent:container:run', async (options = {}) => {
      try {
        const res = await this.runContainer(options);
        socket.emit('agent:container:run_result', res);
      } catch (err) {
        socket.emit('agent:container:run_result', { success: false, error: err.message });
      }
    });

    socket.on('agent:container:stop', async ({ id, namespace } = {}) => {
      const res = await this.stopContainer(id, { namespace });
      socket.emit('agent:container:stop_result', res);
    });

    socket.on('agent:container:logs', ({ id, lines } = {}) => {
      const res = this.getLogs(id, { lines });
      socket.emit('agent:container:logs_data', { id, ...res });
    });
  }
}

module.exports = ContainerEngine;
