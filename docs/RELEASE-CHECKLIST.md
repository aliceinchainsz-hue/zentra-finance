# Release acceptance / Yayın kabulü

A source branch, a tag, and a published release are different things. Do not replace an earlier published artifact.

- [ ] Select an exact commit SHA on protected `main` after review. Confirm all mandatory checks completed successfully for **that SHA**, not just the latest branch run or an earlier tag.
- [ ] In a new Windows user profile, VM or equivalent clean environment, follow the **published user instructions** with only the source tag or the candidate package. Use synthetic data. Exercise startup, representative core workflow, and backup/restore into an isolated target when supported. Record OS, tool versions and commands.
- [ ] Confirm version, exact commit, installation/upgrade instructions, changes, and known issues in the release notes. Record the clean-install receipt; do not include actual customer data or internal filesystem paths.
- [ ] Create the version tag for that SHA and verify the tag resolves to the same commit (`git rev-parse "<tag>^{commit}"`). Publish only after review; include the exact tag/commit and test links in the release notes.
- [ ] For downloadable build artifacts, publish a SHA-256 manifest alongside the artifacts. Download from the actual release page in a clean environment and compare its SHA-256 before marking the release verified. For source-only releases, state that explicitly; GitHub's generated source archives are not custom build artifacts.
- [ ] Recheck the public release page, verification instructions and the private advisory link after approval. Require tests and human review of dependency-update PRs; do not configure automatic merging.

## Source install

Check out the exact tag in an empty folder. Use the documented Node runtime and normal local setup, not an existing profile. Verify first administrator setup, one synthetic finance workflow, read-only verification, and backup/restore into a separate throw-away folder. Check the Windows launcher and normal source startup; confirm CI for the exact tagged commit.
