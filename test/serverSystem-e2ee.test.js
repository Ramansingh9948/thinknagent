// serverSystem encryption: the mesh between nodes, secrets sealed to a node,
// and the k3s join token / kubeconfig.  node --test test/
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');

const seal = require('../lib/seal');
const { Mesh, loadNodeKey } = require('../lib/serverSystem/mesh');
const { K3s } = require('../lib/serverSystem/k3s');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tnc-agent-'));
const keyId = k => seal.fingerprint(k).replace(/-/g, '');
const quiet = () => {};
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

test('the node key is made once, 0600, and reused', () => {
  const dir = tmp();
  const a = loadNodeKey(dir);
  assert.deepStrictEqual(loadNodeKey(dir), a);
  assert.strictEqual(fs.statSync(path.join(dir, 'node-key.json')).mode & 0o777, 0o600);
  assert.strictEqual(seal.publicFromPrivate(a.privateKey), a.publicKey);
});

test('mesh: pods on one node reach a published port on another, over TLS keyed by the node keys', async () => {
  const backend = net.createServer(s => s.on('data', d => s.write(`echo:${d}`)));
  await new Promise(r => backend.listen(0, '127.0.0.1', r));
  const appPort = backend.address().port;
  const kA = loadNodeKey(tmp()), kB = loadNodeKey(tmp()), kX = loadNodeKey(tmp());
  const [pA, pB, pX] = await Promise.all([freePort(), freePort(), freePort()]);
  const A = new Mesh({ key: kA, port: pA, bind: '127.0.0.1', log: quiet });
  const B = new Mesh({ key: kB, port: pB, bind: '127.0.0.1', log: quiet });
  const X = new Mesh({ key: kX, port: pX, bind: '127.0.0.1', log: quiet });   // not a member of the cluster
  const nodes = [{ agentId: 'a', address: '127.0.0.1', mesh: { key: kA.publicKey, port: pA } },
                 { agentId: 'b', address: '127.0.0.1', mesh: { key: kB.publicKey, port: pB } }];
  A.setNodes(nodes); B.setNodes(nodes);
  X.setNodes([...nodes, { agentId: 'x', address: '127.0.0.1', mesh: { key: kX.publicKey, port: pX } }]);
  B.setAllowedPorts([appPort]);
  await B.listen();
  const talk = sock => new Promise(resolve => {
    let got = '';
    sock.on('data', d => { got += d; if (got.includes('echo:')) { sock.destroy(); resolve(got); } });
    sock.on('error', () => resolve(`error:${got}`));
    sock.on('close', () => resolve(got || 'closed'));
    sock.write('hello');
  });
  try {
    assert.ok(A.isSelf('a') && !A.isSelf('b'));
    const s = A.connect({ nodeAgentId: 'b', address: '127.0.0.1' }, appPort);
    assert.strictEqual(s.encrypted, true);
    assert.strictEqual(await talk(s), 'echo:hello');
    s.destroy();
    // B forwards only to what its pods publish
    assert.doesNotMatch(await talk(A.connect({ nodeAgentId: 'b' }, appPort + 1)), /echo/);
    // a machine whose key B does not know cannot complete the handshake
    assert.doesNotMatch(await talk(X.dial('b', appPort)), /echo/);
    // a node without a mesh key is not sent pod traffic in clear
    A.setNodes([...nodes, { agentId: 'old', address: '127.0.0.1' }]);
    assert.strictEqual(A.connect({ nodeAgentId: 'old', address: '127.0.0.1' }, appPort), null);
  } finally {
    B.close(); backend.close();
  }
});

test('kubelet opens secrets sealed to this node when it creates the container', async () => {
  const { Kubelet } = require('../lib/serverSystem/kubelet');
  const stateDir = tmp();
  const created = [];
  const dock = {
    ensureImage: async () => {}, ensureNetwork: async () => {}, request: async () => ({ status: 404 }),
    create: async (name, body) => { created.push(body); return { Id: 'c1' }; }, start: async () => {},
  };
  const k = new Kubelet({ dock, stateDir, log: quiet, roomId: () => 'room1', nodeId: 'n1', address: '127.0.0.1' });
  const me = { id: keyId(k.nodeKey.publicKey), publicKey: k.nodeKey.publicKey };
  const other = seal.generateKeyPair();
  const template = { image: 'app:1', env: { PLAIN: '1' }, ports: [], resources: { memoryMB: 64, cpu: 0.1 },
                     sealedEnv: { DB_PASSWORD: seal.seal('pw-123', [me], 'room/room1/secret/DB_PASSWORD') } };
  await k._create({ name: 'p1', deployment: 'd', templateHash: 'h', template });
  assert.ok(created[0].Env.includes('DB_PASSWORD=pw-123'));
  assert.ok(created[0].Env.includes('PLAIN=1'));
  const notMine = { ...template, sealedEnv: { DB_PASSWORD: seal.seal('x', [{ id: keyId(other.publicKey), publicKey: other.publicKey }], 'room/room1/secret/DB_PASSWORD') } };
  await assert.rejects(k._create({ name: 'p2', deployment: 'd', templateHash: 'h', template: notMine }), /not sealed for this server/);
  const otherRoom = { ...template, sealedEnv: { DB_PASSWORD: seal.seal('x', [me], 'room/room2/secret/DB_PASSWORD') } };
  await assert.rejects(k._create({ name: 'p3', deployment: 'd', templateHash: 'h', template: otherRoom }), /cannot be opened here/);
  k.stop();
});

test('k3s: the join token is sealed to each joining node; the kubeconfig to the asking CLI', async () => {
  const containers = [];
  const dock = {
    ensureImage: async () => {}, remove: async () => {}, start: async () => {},
    create: async (name, body) => { containers.push({ name, body }); return { Id: name }; },
    request: async () => ({ status: 200, body: { State: { Running: true }, Config: { Image: 'rancher/k3s:v1.31.4-k3s1', Labels: { 'tnc.k3s.role': containers.at(-1)?.body.Labels['tnc.k3s.role'] } } } }),
  };
  const dirS = tmp(), dirA = tmp();
  const keyS = loadNodeKey(dirS), keyA = loadNodeKey(dirA);
  const server = new K3s({ dock, stateDir: dirS, nodeKey: keyS, address: '10.0.0.1', roomId: () => 'r', log: quiet });
  const agent = new K3s({ dock, stateDir: dirA, nodeKey: keyA, address: '10.0.0.2', roomId: () => 'r', log: quiet });
  containers.length = 0;
  dock.request = async () => ({ status: 404 });
  const r = await server.server({ peers: [{ agentId: 'A', mesh: { key: keyA.publicKey } }, { agentId: 'old' }] });
  assert.strictEqual(r.url, 'https://10.0.0.1:6443');
  assert.deepStrictEqual(Object.keys(r.tokens), ['A']);
  const token = fs.readFileSync(path.join(dirS, 'k3s', 'token'), 'utf8');
  assert.ok(!r.tokens.A.includes(token));
  assert.ok(containers[0].body.Cmd.includes('--flannel-backend=wireguard-native') && containers[0].body.Cmd.includes('--secrets-encryption'));
  assert.strictEqual(containers[0].body.HostConfig.NetworkMode, 'host');
  await agent.agent({ envelope: r.tokens.A });
  assert.ok(containers[1].body.Env.includes(`K3S_TOKEN=${token}`));
  assert.ok(containers[1].body.Env.includes('K3S_URL=https://10.0.0.1:6443'));
  await assert.rejects(new K3s({ dock, stateDir: tmp(), nodeKey: loadNodeKey(tmp()), address: 'x', roomId: () => 'r', log: quiet }).agent({ envelope: r.tokens.A }), /not sealed/);

  fs.writeFileSync(path.join(dirS, 'k3s', 'kubeconfig.yaml'), 'clusters:\n- cluster:\n    server: https://127.0.0.1:6443\n');
  dock.request = async () => ({ status: 200, body: { State: { Running: true }, Config: { Image: 'rancher/k3s:v1.31.4-k3s1', Labels: { 'tnc.k3s.role': 'server' } } } });
  const cli = seal.generateKeyPair();
  const env = await server.kubeconfig(cli.publicKey);
  assert.match(seal.open(env, { id: 'cli', ...cli }, 'room/r/k8s/kubeconfig'), /server: https:\/\/10\.0\.0\.1:6443/);
});

test('ingress on one node serves a pod on another node through the mesh', async () => {
  const http = require('http');
  const { Ingress } = require('../lib/serverSystem/ingress');
  const app = http.createServer((req, res) => res.end(`pod saw ${req.headers.host} ${req.url}`));
  await new Promise(r => app.listen(0, '127.0.0.1', r));
  const kA = loadNodeKey(tmp()), kB = loadNodeKey(tmp());
  const [pA, pB, httpPort] = await Promise.all([freePort(), freePort(), freePort()]);
  const nodes = [{ agentId: 'a', address: '127.0.0.1', mesh: { key: kA.publicKey, port: pA } }, { agentId: 'b', address: '127.0.0.1', mesh: { key: kB.publicKey, port: pB } }];
  const A = new Mesh({ key: kA, port: pA, bind: '127.0.0.1', log: quiet });
  const B = new Mesh({ key: kB, port: pB, bind: '127.0.0.1', log: quiet });
  A.setNodes(nodes); B.setNodes(nodes); B.setAllowedPorts([app.address().port]);
  await B.listen();
  const ing = new Ingress({ nodeId: 'a', httpPort, httpsPort: await freePort(), bind: '127.0.0.1', log: quiet, connect: (e, p) => A.connect(e, p) });
  await ing.update([{ host: 'shop.test', port: 80, tls: null, endpoints: [{ nodeAgentId: 'b', address: '127.0.0.1', ports: { 80: app.address().port } }] }]);
  try {
    const body = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: httpPort, path: '/cart', headers: { host: 'shop.test' } }, res => {
      let d = ''; res.on('data', c => { d += c; }); res.on('end', () => resolve(d));
    }).on('error', reject));
    assert.strictEqual(body, 'pod saw shop.test /cart');
  } finally {
    ing.close(); B.close(); app.close();
  }
});

test('mesh: before any node list (an older control plane) traffic still flows, with a warning', async () => {
  const backend = net.createServer(s => s.end('ok'));
  await new Promise(r => backend.listen(0, '127.0.0.1', r));
  const logs = [];
  const m = new Mesh({ key: loadNodeKey(tmp()), port: await freePort(), log: l => logs.push(l) });
  m.setNodes(undefined);                    // the sync carried no "nodes"
  const s = m.connect({ nodeAgentId: 'b', address: '127.0.0.1' }, backend.address().port);
  const got = await new Promise(r => { let d = ''; s.on('data', c => { d += c; }); s.on('close', () => r(d)); });
  assert.strictEqual(got, 'ok');
  assert.match(logs.join('\n'), /not encrypted until it is updated/);
  m.setNodes([]);                           // a current control plane: keys required from now on
  assert.strictEqual(m.connect({ nodeAgentId: 'b', address: '127.0.0.1' }, backend.address().port), null);
  backend.close();
});
