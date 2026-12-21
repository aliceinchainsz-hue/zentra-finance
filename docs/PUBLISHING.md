# Publishing checklist / Yayın öncesi kontrol listesi

## 1. Placeholders to replace at publish time

The repository contains only the neutral placeholder OWNER. Replace it with the real GitHub owner handle at
publish time, in the orphan release copy only (section 3), never in the development history:

| File | Placeholder |
|---|---|
| .github/ISSUE_TEMPLATE/config.yml | https://github.com/OWNER/zentra-finance/security/advisories/new |
| CHANGELOG.md | compare/release links at the bottom (https://github.com/OWNER/zentra-finance/...) |
| README.md | git clone <repository-url> / <depo-adresi> (EN, TR and the one-command block at the top) |

Commands (run inside the release copy; <github-owner> is the real handle, typed in the shell, not stored in a file):

    OWNER_HANDLE=<github-owner>
    URL="https://github.com/$OWNER_HANDLE/zentra-finance"
    sed -i "s#github.com/OWNER/zentra-finance#github.com/$OWNER_HANDLE/zentra-finance#g" .github/ISSUE_TEMPLATE/config.yml CHANGELOG.md
    sed -i "s#<repository-url>#$URL.git#g; s#<depo-adresi>#$URL.git#g" README.md
    rg -n "github.com/OWNER/|<repository-url>|<depo-adresi>" --hidden -g '!.git' -g '!docs/PUBLISHING.md'   # must print nothing
    npm run privacy

Privacy: npm run privacy (the same command CI runs, no environment variable) skips the project's own public repository
reference for any owner: github.com/<owner>/zentra-finance, with or without .git and sub paths, and
<owner>@users.noreply.github.com. Any other occurrence of the owner handle is still reported (tested in
test/privacy-scan.test.mjs). The private trace scan (rg with your private pattern list) excludes only that exact URL, e.g.
rg -i "<private pattern>" --hidden -g '!.git' | rg -v "github.com/$OWNER_HANDLE/zentra-finance" must print nothing.

## 2. Pre-publish gates

1. `npm run check` and `npm test` pass on Node 24.15+ (Linux and Windows CI green).
2. Privacy gate: `npm run privacy` is clean (optionally with `PRIVACY_EXTRA_TERMS_FILE` pointing to a private term list kept outside the repo). Trace scan prints nothing: `rg -i "<private names, paths, ids>" --hidden -g '!.git'` (keep the private pattern list outside the repository).
3. `package.json` version equals the top released section in `CHANGELOG.md`; generate notes with `node scripts/release-notes.mjs <version>`.
4. No database, backup, log or `.env` file is tracked: `git ls-files | rg -i "\.(sqlite|db|wal|shm|log|env)$"` prints nothing.
5. Browser job green (npm run test:browser).
6. Tag `v<version>`, create the GitHub release with the generated notes, enable private vulnerability reporting.

## 3. Publish a fresh history

Earlier local commits still contain internal development notes that were removed from the tree (dated
delivery/research notes, developer paths). **Do not push the local history.** Publish the current tree as a
new single root commit, e.g. `git checkout --orphan release && git add -A && git commit -m "Zentra Finance <version>"`, then
run `npm run privacy` and the trace scan on that commit before pushing.

## 4. Release rehearsal (no push)

    rm -rf /tmp/zentra-finance-publish && mkdir /tmp/zentra-finance-publish
    git archive HEAD | tar -x -C /tmp/zentra-finance-publish
    cd /tmp/zentra-finance-publish && git init -q && git add -A && git commit -qm "Zentra Finance <version>"
    npm run privacy && npm run check && npm test

test/artifacts/schema-v9-baseline-v0140rc1 (about 0.7 MB) is the frozen schema v9 writer/reader that
test/schema-v10.test.mjs needs (genuine v9 profiles, v9 reader against v10 files); keep it in the published tree.

For every new tag and public release, use the [release acceptance checklist](RELEASE-CHECKLIST.md).
