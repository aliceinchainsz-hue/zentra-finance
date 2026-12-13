# Contributing to Zentra Finance

Thanks for your interest! / İlginiz için teşekkürler!

## Ground rules

- **Zero runtime dependencies.** Use Node.js built-ins only (`node:sqlite`, `node:http`, `node:crypto`, ...).
  Pull requests that add npm dependencies, bundlers or build steps will not be accepted without prior discussion.
- **Node.js `>=24.15.0 <25`.**
- **Financial correctness first.** Money is exact scaled `BigInt`; journals must balance; posted records are
  append-only and corrected through reasoned reversals; commands are idempotent. Do not weaken these invariants.
- **Synthetic data only.** Never commit real customer data, real credentials, personal paths or SQLite files.
  Test addresses must use `*.local` or `example.com`.

## Workflow

1. Fork and create a topic branch from `main`.
2. Make focused changes with tests (`node:test`) covering the behaviour.
3. Run the full suite locally: `npm test` (must pass with 0 failures).
4. Open a pull request describing the problem, the change and how it was verified. CI must be green.

## Style

- ES modules (`.mjs`), no transpilation.
- Keep public error codes and HTTP statuses stable; document any contract change in `docs/`.
- Windows-only tests must skip cleanly on other platforms (`process.platform !== 'win32'`).

## Reporting bugs

Use GitHub issues with steps to reproduce, expected/actual behaviour, OS and Node version.
For security issues, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

By contributing you agree that your contributions are licensed under the [MIT License](LICENSE).
