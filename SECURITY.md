# Security Policy

## Supported Versions

Only the latest minor release of `thinknagent` receives security updates.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Email details (steps to reproduce, impact, and suggested remediation if available) to:

- **security@thinkncollab.com**

We aim to acknowledge reports within 48 hours and provide a fix timeline within 7 business days.

## Security Model Highlights

- **Local Consent > Remote Control:** Remote roles (`monitor`, `shell`, `admin`) can never exceed local capability caps in `~/.thinknagent/config.json` (`allowShell`, `allowContainers`, `allowK3s` default to `false`).
- **Least Privilege:** Run `thinknagent` under a dedicated non-root user with the hardened systemd unit (`thinknagent daemon install`).
- **Zero-Trust Enrollment:** Agents generate an X25519 key pair (`~/.thinknagent/agent-key.json`, `0600`) so the control plane can seal approved tokens exclusively to the agent.
- **Tamper-Evident Audit Log:** Sensitive actions are written to `~/.thinknagent/audit.log` (`0600`) with a SHA-256 hash chain verifiable via `thinknagent audit --verify`.
