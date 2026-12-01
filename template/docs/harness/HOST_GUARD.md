# Host guard

BLUF: `execution/host_guard.py` stops a runaway command from exhausting host memory. It refuses
heavy work when swap, memory pressure or disk is bad, caps parallel heavy builds host-wide, kills
a timed-out command's whole process group, and reaps strays left behind after any run. It exists
because an orphaned fan of `next build` processes panicked a 36 GB Mac (InunuNet/Athanor#1527).

## When to wrap work

Wrap any build, test fan or mass assertion batch: `next build`, `cargo build`, `xcodebuild`,
`npm run build`, bulk gate runs. Never run builds in parallel and never use more than 2 workers.

## Usage

```
python3 execution/host_guard.py check [--json]
python3 execution/host_guard.py run [--timeout SECS] [--heavy] [--wait SECS] -- CMD...
```

- `check` exits 0 when healthy, 3 with one stderr line per breach (`swap`, `pressure`, `disk`). Swap counts only alongside `warn`/`critical` or unreadable pressure.
  `--json` prints `{"swap_pct","pressure","disk_free_gb","ok","breaches","unreadable"}`. A metric
  that cannot be read counts as ok and is listed under `unreadable`.
- `run` starts CMD with stdio inherited in its own process group.
  - `--heavy` waits up to `--wait` seconds (default 600, polling every 5) for a healthy `check`
    and a free host build slot, then holds the slot for CMD's life.
  - `--timeout SECS` sends SIGTERM to the group, waits 5 s, then SIGKILL.
  - After CMD exits for any reason, any process left in its group is killed and reported
    (`host_guard: reaped N stray process(es)`).

Example: `python3 execution/host_guard.py run --heavy --timeout 1200 -- npm run build`

## Exit codes

| Code | Meaning |
|---|---|
| 0 | ok (check) or CMD exited 0 |
| 3 | `check` found a breach |
| 75 | `--heavy` refused: `build slot busy` or the named breach, within `--wait` |
| 124 | `--timeout` expired, group killed |
| 128+n | CMD died from signal n |
| other | CMD's own exit code |

## Environment variables

| Variable | Default | Effect |
|---|---|---|
| `ATHANOR_GUARD_SWAP_PCT` | 75 | swap used above this percent is a breach, but only with `warn`/`critical` or unreadable pressure |
| `ATHANOR_GUARD_MIN_DISK_GB` | 20 | free disk (cwd filesystem) below this is a breach |
| `ATHANOR_GUARD_WAIT` | 600 | default for `run --wait` |
| `ATHANOR_GUARD_GATE_WAIT` | 300 | seconds `contract.py gate` waits for a healthy host before each check, then runs anyway with a WARN |
| `ATHANOR_MAX_HEAVY_BUILDS` | 2 | host-wide heavy build slots |
| `ATHANOR_GUARD_HEAVY_HELD` | unset | set by a `--heavy` guard for its descendants: a nested `--heavy` runs under that slot instead of taking another |
| `ATHANOR_GUARD_REGISTRIES` | unset | set by guards and `contract.py gate`: files listing process groups that nested guards started in their own sessions, so an outer kill reaches them |
| `ATHANOR_LOCKS_DIR` | `~/.athanor/locks` | where `build-slot-<i>.lock` files live |
| `ATHANOR_GUARD_FAKE` | unset | test hook: JSON overriding `swap_pct`, `pressure`, `disk_free_gb`; absent keys read as healthy |

Pressure is a breach at `warn` or `critical`.

## Platform notes

- macOS: `sysctl vm.swapusage` and `kern.memorystatus_vm_pressure_level`.
- Linux: `/proc/meminfo`; pressure is warn below 10% MemAvailable, critical below 5%.
- Windows: `GlobalMemoryStatusEx` via ctypes (page file beyond RAM as swap, memory load 90 warn,
  95 critical). Process groups use `CREATE_NEW_PROCESS_GROUP`; kills use `taskkill /T /F`.
- Windows reap limit: there is no process-group membership query, so a stray that was
  reparented away from CMD's root process before the root exited cannot be found; `taskkill /T`
  only follows the live parent chain. Timeout kills (root still alive) cover the whole tree.
- Nested cleanup: every guard and every `contract.py gate` owns a registry file for its subtree
  and records its child groups in each ancestor's file. A guard times out or is signalled, and its
  nested guards' children die with it; a gate does the same for each check's group, and a gate
  that is signalled stops and reaps its running check. If `$TMPDIR` is unwritable the guard runs
  the command without a registry and says so on stderr.
- Orphan-proofing (POSIX): the command's session leader double-forks a watchdog into the command's
  process group before exec (it is reparented to init, so it is never the command's child and
  `os.wait()` in the command fails at once). It blocks on a pipe whose write end only the guard holds. If the
  guard dies without sending its "done" byte (SIGKILL by a supervisor, `timeout`, `kill -9`), the
  pipe hits EOF and the watchdog kills the group (SIGTERM, 1 s, SIGKILL), including a
  SIGTERM-ignoring command. It ignores TERM, INT and HUP, is excluded from the stray count and
  from the "group still alive" test, and exits when the guard finishes. Without `ps` the guard
  cannot tell the watchdog from a stray, so it stops the watchdog early (no backstop in that case).
- Windows gap: no watchdog and no Job Object (`KILL_ON_JOB_CLOSE`) yet, so a SIGKILLed guard
  there can still orphan the command. Open item.
- Heavy re-entrancy: a `--heavy` run under an ancestor's slot always runs the pressure check,
  then takes the sub-lock `build-slot-N.lock.nested` on that slot, so one serial nested call
  shares the slot. Parallel siblings find the sub-lock busy and compete for a normal host slot
  (wait or refuse as usual).
- Registry identity: entries record the group leader's pid and start time (`ps -o lstart`, or
  `/proc/<pid>/stat` field 22 on Linux). A live leader with a different start time is a stale
  entry and is never signalled; a leader gone while its group lives is ours; an identity that
  cannot be read (no `ps`) is logged and not signalled.
- Windows waits in 0.5 s slices so Ctrl-C raises, then runs `taskkill /T /F`.
- Signals inherited as ignored (`nohup`, background jobs) stay ignored in the guard and in
  `contract.py gate`.
- Slot locks use flock on POSIX and msvcrt locking on Windows; a crashed holder frees its slot
  because the OS drops the lock.
