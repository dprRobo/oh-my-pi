# Prepare a local update candidate

`scripts/prepare-local-update.ts` replays the maintained local patches onto an explicitly approved upstream commit. It never installs an OMP runtime, changes the selected executable, or activates the candidate.

## Check patch replay

Use a linked maintainer worktree containing the updater, marker suite, and reviewed patch series. The full 40-character upstream SHA must already exist locally; the updater does not fetch or select a latest revision. Choose a new destination whose parent directory exists.

```sh
bun scripts/prepare-local-update.ts \
  --upstream "$APPROVED_UPSTREAM" \
  --destination "$NEW_LINKED_WORKTREE" \
  --dry-run
```

Dry-run validates every patch digest, creates a temporary detached linked worktree beside the destination, and checks and applies the complete series in order. It removes only its temporary worktree. The requested destination stays absent. Printed build and verification commands are a plan, not evidence that a binary exists or passed.

`SIGINT` and `SIGTERM` cancel preparation. The updater forwards `SIGTERM` to its active child process group on POSIX, escalates to `SIGKILL` after one second if needed, and waits for the child and its output pipes before cleanup. Cleanup runs despite cancellation. Uncatchable termination such as `SIGKILL` or power loss cannot provide this guarantee.

If replay and cleanup both fail, the error retains both causes. Worktree removal and temporary-directory removal are attempted independently. A failed Git removal can leave a shared worktree registration even after directory removal; inspect the reported path and registration before any manual cleanup. Cleanup failure is not a successful dry-run.

The repository-owned `scripts/local-patches/series.json` has this shape:

```json
{"patches":[{"file":"0001-restricted-startup.patch","sha256":"<64 lowercase hexadecimal characters>"}]}
```

Entries are ordered, unique `.patch` basenames. Each patch must be a regular file beside the manifest. Maintain the patches and their SHA256 values together after the reviewed source change is committed. Missing patches, invalid hashes, and apply conflicts stop preparation. There is no retry, three-way merge, rejected-hunk output, or skipped patch.

## Build and verify later

**Building a new OMP binary requires separate owner authorization.** This implementation task does not authorize running full mode. For a future authorized run, hold the host's shared heavy-build/check slot for the entire invocation and use the repository-required Bun version (currently at least 1.4.4) on `PATH`.

Without `--dry-run`, the updater creates the requested fresh detached worktree, replays the series, and runs these fixed commands there:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run build:native
bun --cwd=packages/coding-agent run build
```

The first command installs dependencies only in the candidate; lifecycle scripts are disabled. The remaining commands use the existing native and binary build recipes. Do not substitute `bun setup`: it also links the runtime globally.

The updater hashes `packages/coding-agent/dist/omp`, then runs the maintainer worktree's independent marker suite:

```sh
OMP_TEST_BINARY="$NEW_LINKED_WORKTREE/packages/coding-agent/dist/omp" \
OMP_TEST_BINARY_SHA256="<computed binary SHA256>" \
bun test /absolute/maintainer/worktree/packages/coding-agent/test/cli-restricted-startup.test.ts
```

The marker suite must validate the supplied digest and exercise that exact staged executable, not an installed `omp`. A successful exit from a synthetic orchestration fixture is not real binary verification.

Only after verification passes and the binary and suite hashes remain unchanged does the updater write `.agent/local-update-receipt.json` inside the candidate. It records the approved upstream SHA, manifest digest, ordered patch identities, exact binary path and digest, and marker-suite path and digest with `passed: true`. This receipt describes one verified candidate, not permission to activate it. Retain the maintainer worktree and its test fixtures as verification provenance.

On failure, full mode leaves its candidate for diagnosis without issuing a verification receipt. Do not reuse that destination; inspect the failure and choose a fresh destination for a separately authorized attempt. The selected runtime remains unchanged. Installation, runtime switching, and release approval remain separate owner actions.
