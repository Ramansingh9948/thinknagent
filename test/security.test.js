'use strict';

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('node:fs');
const os     = require('node:os');
const path   = require('node:path');

const capabilities = require('../lib/capabilities');
const audit        = require('../lib/audit');
const enrollment   = require('../lib/enrollment');
const seal         = require('../lib/seal');
const { encryptE2EE, decryptE2EE } = require('../lib/e2ee');
const ProbeRunner  = require('../lib/probes');
const Orchestrator = require('../lib/orchestrator');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tnc-sec-test-'));
}

test('capabilities: defaults deny shell, containers, and k3s', () => {
  const caps = capabilities.readCaps({});
  assert.equal(caps.shell, false);
  assert.equal(caps.containers, false);
  assert.equal(caps.k3s, false);
  assert.equal(capabilities.isEnabled('shell', {}), false);
  assert.equal(capabilities.isEnabled('containers', { allowContainers: true }), true);
  assert.equal(capabilities.isEnabled('k3s', { allowK3s: true }), true);
});

test('capabilities: allowedRegistries enforces registry allowlist', () => {
  const cfg = { allowedRegistries: ['ghcr.io', 'registry.example.com'] };
  assert.equal(capabilities.extractRegistry('nginx:latest'), 'docker.io');
  assert.equal(capabilities.extractRegistry('ghcr.io/org/app:1'), 'ghcr.io');
  assert.equal(capabilities.isImageAllowed('ghcr.io/org/app:1', cfg), true);
  assert.equal(capabilities.isImageAllowed('sub.registry.example.com/a:1', cfg), true);
  assert.equal(capabilities.isImageAllowed('nginx:latest', cfg), false);
  assert.equal(capabilities.isImageAllowed('nginx:latest', {}), true);
});

test('audit: hash chain verifies intact log, redacts secrets, and detects tampering', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'audit.log');
  try {
    audit.log('agent:approved', 'ok', { agentToken: 'super-secret', role: 'monitor' }, { filePath: file });
    audit.log('shell:open', 'denied', { reason: 'local_cap_disabled' }, { filePath: file });

    const entries = audit.readEntries(10, file);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].details.agentToken, '[REDACTED]');

    const ok = audit.verify(file);
    assert.equal(ok.ok, true);
    assert.equal(ok.count, 2);

    // Tamper with first entry
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    const first = JSON.parse(lines[0]);
    first.outcome = 'tampered';
    lines[0] = JSON.stringify(first);
    fs.writeFileSync(file, lines.join('\n') + '\n');

    const bad = audit.verify(file);
    assert.equal(bad.ok, false);
    assert.equal(bad.failedAt, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('enrollment: generates 0600 X25519 keypair and opens sealed token for matching agentId', () => {
  const dir = tmpDir();
  const keyFile = path.join(dir, 'agent-key.json');
  try {
    const kp1 = enrollment.ensureKeyPair(keyFile);
    const kp2 = enrollment.ensureKeyPair(keyFile);
    assert.equal(kp1.publicKey, kp2.publicKey);
    assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);

    const agentId = 'agent-abc-123';
    const sealedToken = seal.seal(
      'tok_secret_value',
      [{ id: agentId, publicKey: kp1.publicKey }],
      enrollment.tokenContext(agentId)
    );

    const res = enrollment.resolveApprovedToken({ agentId, sealedToken }, kp1);
    assert.equal(res.sealed, true);
    assert.equal(res.token, 'tok_secret_value');

    assert.throws(() => {
      enrollment.resolveApprovedToken({ agentId: 'other-agent', sealedToken }, kp1);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('e2ee: PBKDF2-SHA256 round-trip and fail-closed on missing/wrong key', () => {
  const ct = encryptE2EE('sensitive-log-line', 'room-42', 'strong-seed');
  assert.equal(ct.startsWith('e2ee:'), true);
  assert.equal(decryptE2EE(ct, 'room-42', 'strong-seed'), 'sensitive-log-line');
  assert.equal(decryptE2EE(ct, 'room-42', 'wrong-seed'), null);
  assert.equal(decryptE2EE('e2ee:short', 'room-42', 'strong-seed'), null);
  assert.equal(encryptE2EE('should-not-leak', null, null), null);
});

test('probes & orchestrator: block host exec probes, unknown probes, and non-loopback SSRF', async () => {
  const pr = new ProbeRunner();
  assert.equal(await pr._execProbe({ command: 'echo test' }, 500), false);
  assert.equal(await pr._runProbe({ unknownType: true }, 500), false);
  assert.equal(await pr._httpProbe({ host: '169.254.169.254', port: 80, path: '/' }, 500), false);
  assert.equal(await pr._tcpProbe({ host: '10.0.0.1', port: 22 }, 500), false);

  const orch = new Orchestrator();
  await assert.rejects(() => orch.applyPod({
    metadata: { name: 'bad;name' },
    spec: { containers: [{ image: 'nginx' }] },
  }));
  await assert.rejects(() => orch.applyPod({
    metadata: { name: 'valid-pod' },
    spec: { containers: [{ image: 'nginx', probes: { liveness: { exec: { command: 'id' } } } }] },
  }));
});
