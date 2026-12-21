# Security Policy

## Supported versions

Only the latest patch in the 0.15.x release series receives security fixes. Older release series are unsupported.

## Reporting a vulnerability

Do not open a public issue. [Report a vulnerability privately](https://github.com/aliceinchainsz-hue/zentra-finance/security/advisories/new). Include the affected version, impact and reproduction steps with synthetic data. Do not share credentials, backups or real records. We aim to acknowledge reports within 7 days.

## Security design

- Local only: the HTTP server binds to `127.0.0.1` and rejects non-local `Host` headers. Do not expose it
  to a network or put it behind a public reverse proxy; it is not designed as a multi-tenant internet service.
- No default/demo credentials at normal startup; the first administrator is created with an interactive local
  CLI (`npm run setup:first-admin`) and the password is never read from argv or environment variables.
- Passwords: `scrypt` with per-user salt and constant-time comparison; sessions use cookies + CSRF tokens.
- Integrity: hash-chained audit log, idempotent commands, verified backup and restore into a new target only.

## Operator responsibilities

- The SQLite database, WAL/SHM files and backups are **not encrypted** by the application. Store the profile in
  a private folder (restrictive OS ACLs) on an encrypted disk, and keep external backup copies confidential.
- Never commit `*.sqlite`, `.env`, keys or backups (see `.gitignore`).
