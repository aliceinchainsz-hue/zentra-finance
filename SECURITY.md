# Security Policy

## Supported versions

| Version | Supported |
| ------- | --------- |
| 0.13.x  | ✅ |
| < 0.13  | ❌ |

## Reporting a vulnerability

Please **do not** open a public issue. Report privately via GitHub's
"Report a vulnerability" (Security Advisories) on this repository. Include affected version, steps to
reproduce and impact. We aim to acknowledge reports within 7 days.

Lütfen güvenlik açıklarını herkese açık issue olarak değil, GitHub Security Advisories üzerinden özel olarak bildirin.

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
