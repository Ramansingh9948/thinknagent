'use strict';

/**
 * Local capability gates — local consent always overrides remote control-plane roles.
 *
 * Even if the remote control plane promotes an agent to `shell` or `admin`,
 * thinknagent refuses sensitive operations unless explicitly enabled in
 * ~/.thinknagent/config.json (via `thinknagent cap enable <cap>` or init flags).
 *
 * Default posture is least-privilege (all sensitive caps disabled).
 */

const store = require('./store');

const CAP_MAP = {
  shell:      'allowShell',
  containers: 'allowContainers',
  k3s:        'allowK3s',
};

const VALID_CAPS = Object.keys(CAP_MAP);

function readCaps(cfg = null) {
  const c = cfg || store.read();
  return {
    shell:             c.allowShell === true,
    containers:        c.allowContainers === true,
    k3s:               c.allowK3s === true,
    allowedRegistries: Array.isArray(c.allowedRegistries)
      ? c.allowedRegistries.map(r => String(r).trim().toLowerCase()).filter(Boolean)
      : [],
  };
}

function isEnabled(cap, cfg = null) {
  const key = CAP_MAP[cap];
  if (!key) return false;
  return Boolean((cfg || store.read())[key] === true);
}

function setEnabled(cap, enabled) {
  const key = CAP_MAP[cap];
  if (!key) {
    throw new Error(`Unknown capability "${cap}". Valid capabilities: ${VALID_CAPS.join(', ')}`);
  }
  store.set(key, Boolean(enabled));
  return readCaps();
}

/**
 * Extract the registry hostname from a container image reference.
 * Defaults to "docker.io" when no explicit registry host is present.
 */
function extractRegistry(image) {
  const ref = String(image || '').trim();
  const slash = ref.indexOf('/');
  if (slash === -1) return 'docker.io';
  const first = ref.slice(0, slash);
  if (first.includes('.') || first.includes(':') || first === 'localhost') {
    return first.toLowerCase();
  }
  return 'docker.io';
}

function isImageAllowed(image, cfg = null) {
  const { allowedRegistries } = readCaps(cfg);
  if (!allowedRegistries.length) return true; // no allowlist configured
  const reg = extractRegistry(image);
  return allowedRegistries.some(allowed => reg === allowed || reg.endsWith(`.${allowed}`));
}

module.exports = {
  CAP_MAP,
  VALID_CAPS,
  readCaps,
  isEnabled,
  setEnabled,
  extractRegistry,
  isImageAllowed,
};
