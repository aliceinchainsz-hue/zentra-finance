# Removed `transfer/` manifests (0.12.3 / 0.12.4)

Until 0.13.1-rc.1 the repository carried a `transfer/` folder (`PACKAGE_MANIFEST.json`,
`SECRET_SCAN_POLICY.json`, `CURRENT_ACCEPTANCE.json`, `INPUT_FREEZE.json`, `ASSET_RIGHTS.json`,
`USER_DECISIONS_AND_BACKLOG.json`, `evidence/*.json`) plus `tools/verify-transfer.mjs`.

They described the private hand-over package of 0.12.3/0.12.4: an exact file list with hashes and a
secret-scan policy for that package. In the open-source 0.13.1 tree they were stale (the manifest did
not list the current files, so the check could not pass) and no `node:test` suite read them. The only
consumer was the manual Windows workflow (`tools/verify-windows.mjs`); its `manifest-before` /
`manifest-after` steps were removed and it now runs `npm ci`, `npm run check` and `npm test`.

Source integrity is now covered by Git, CI (`npm run check`, `npm test`) and the release process in
`CONTRIBUTING.md`. The original files remain in the Git history of the initial open-source commit.
