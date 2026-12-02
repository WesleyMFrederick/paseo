# W1018: provider refresh floods the Mac with short-lived omp processes

Measured 2026-12-02 (UTC) by the W1018 harness engineer. Live daemon pid 1506.

## Result in one line

No new code is needed for the spawn flood: fork PR #3 (W959, one OMP catalogue probe per git repository) removes the redundant spawns, and upstream #11646 removes probes of deleted worktrees. The open gap is delivery: no fork PR reaches the live daemon.

## How the live daemon is launched

- `ps`: `Paseo Daemon` (pid 1506) and `Paseo Supervisor` (1504) are children of `/Applications/Paseo.app`. Plugin processes load `/Applications/Paseo.app/Contents/Resources/app.asar/node_modules/@getpaseo/server/dist/...`.
- The app is the signed upstream release 0.17.5 (`CFBundleVersion 0.17.5`, TeamIdentifier `99ZMJMKU9Y`). `Contents/Resources/app-update.yml` says `owner: getpaseo`, `repo: paseo`: it auto-updates from upstream GitHub releases.
- The daemon log prints `"daemonVersion":"0.17.5"` on every line.
- So a change on fork `dev` never reaches the live daemon. It reaches it only (a) as an upstream getpaseo/paseo PR that ships in a release, or (b) if the USER replaces the installed app or daemon with a build from the fork.
- Fork `dev` (236596ce7) branches from upstream at 2026-08-12 and is 1972 commits behind `v0.17.5`. Its `provider-snapshot-manager.ts` (1054 lines) is not the code that runs; `v0.17.5` has 1496 lines there. Fork PR #2 (`chore/dev-sync-upstream`) brings dev up to upstream main, and PR #3 builds on it.

## Mechanism (code that runs)

- `provider-refresh-schedule.ts`: 30-minute interval over 6 providers, so a tick every 5 minutes refreshes one provider.
- `ProviderSnapshotManager.refreshAllTargets`: refreshes the global target, then warms every known workspace target.
- The OMP client in 0.17.5 has no `getCatalogCacheKey`, so each workspace folder gets its own catalogue key and its own `omp --mode rpc-ui` probe. Concurrency is `pLimit(4)` per provider. OMP ready timeout is 20 s (`omp/protocol-session.ts:8`).

## Baseline per refresh pass

Sources: `~/.omp/logs/agent-process-guard.jsonl` (spawn/exit with ppid 1506, command starts `bun --preload .../oh-my-pi/.../omp.ts`) and `~/.paseo/daemon.log`.

| Pass (UTC) | omp probes | provider            | peak concurrent | wall time | max one-process footprint |
| ---------- | ---------- | ------------------- | --------------- | --------- | ------------------------- |
| 01:30      | 27         | omp                 | 6               | 31 s      | 392 MB                    |
| 01:35      | 44         | omp-cos             | 8               | 48 s      | 594 MB                    |
| 01:40      | 31         | omp                 | 6               | 33 s      | 490 MB                    |
| 01:45      | 31         | omp                 | 6               | 31 s      | 468 MB                    |
| 01:50      | 44         | omp-advisor         | 8               | 3 m 38 s  | 531 MB                    |
| 01:55      | 97         | omp-stacktree + omp | 12              | 6 m 1 s   | 484 MB                    |
| 02:05      | 107        | omp-cos + omp       | 11              | 5 m 51 s  | 1884 MB                   |
| 02:15      | 39         | omp                 | 6               | 46 s      | 455 MB                    |
| 02:20      | 50         | omp-advisor         | 3 (sampled)     | ~47 s     | 559 MB                    |
| 02:25      | 52         | omp-stacktree       | 3 (sampled)     | ~1 m 43 s | 535 MB                    |

- Guard log window 01:29:44-02:17:07Z: 435 omp spawns by the daemon; 420 lived under 31 s and all 420 fall inside the passes above (none between passes, so no retry loop from client reads).
- Passes above 5 minutes (01:55, 02:05) overlap the next tick, which is why two providers show up in one pass.
- `ps` + `lsof` sampling (1 s) of the 02:20 pass: summed RSS of probes peaked at 1723 MB; one probe peaked at 184% CPU.
- daemon.log (22:41-02:16Z): 181 `Background provider refresh failed; keeping the last catalogue`, every one `Timed out waiting for OMP to become ready`; 77 `OMP RPC process did not exit after SIGTERM; sending SIGKILL`; 8 `did not report exit after SIGKILL`. By provider: omp-cos 57, omp-stacktree 47, omp-advisor 30, omp-proto 17, omp 15, omp-harness 15.

## After: the same workspace set under PR #3's key rule

PR #3 keys the OMP catalogue by the repository's git common dir (symlinks resolved), falling back to the folder outside git.

- The 181 failures came from 49 folders. Mapped by git common dir they are 6 keys: cc-workflows-plugin 44 folders, oh-my-pi 1, global 1, and 3 worktrees that no longer exist on disk (upstream #11646, `83b80351f`, stops probing those; it is in upstream main, not in 0.17.5).
- The 02:20 pass (34 of 36 sampled probe folders known): 34 folders map to 3 repository keys (cc-workflows-plugin 31, paseo 4, `~/tmp` 1). Expected probes: 3 plus 1 global = 4, against 50 measured.
- PR #3's own smoke: 10 worktrees of one repository went from 10 probes to 1 at warm-up and from 11 to 2 per tick.

| Per refresh pass                      | Before (measured, 0.17.5) | After (PR #3 key rule on the same folders)                |
| ------------------------------------- | ------------------------- | --------------------------------------------------------- |
| omp probes                            | 27-107                    | about 4 (repos + global); PR #3 bounds it at 11           |
| peak concurrent probes                | 6-12                      | at most 4 (pLimit per provider); passes no longer overlap |
| ready-timeout failures (22:41-02:16Z) | 181 over 49 folders       | at most 1 per key per pass, 6 keys                        |

The after column is computed from the key rule on measured folders, not measured on a running daemon: nothing from the fork runs live.

## Candidates considered

| Candidate                                      | Verdict                                                                                           | Evidence                                                                                       |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Share one catalogue across worktrees of a repo | Done by PR #3 (W959)                                                                              | 49 failing folders → 6 keys; 34 folders in 02:20 pass → 3 keys                                 |
| Skip archived or deleted workspaces            | Deleted dirs: upstream #11646. Archived worktrees of a known repo cost nothing once keyed by repo | 3 of 49 failing folders are deleted worktrees                                                  |
| Global concurrency cap across providers        | Not needed after PR #3                                                                            | Overlap only happened in the two passes over 5 minutes, caused by 97-107 probes at 4 at a time |
| Cool-down after a timeout                      | Not needed                                                                                        | A failed key retries only at its next tick, 30 minutes later; no probes seen between passes    |

## Falsify-by

After PR #3 and a sync with upstream main run on the live daemon: count omp spawns with ppid = daemon pid per 5-minute pass in the guard log for 1 hour. Any pass above 11 refutes the fix.
