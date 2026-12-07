# Plan: remove high-availability apps, keep the virtual IP

Status: done. The HA apps, the cluster watcher, locks, replica/sync transfer, the HA UI and
the `list_ha_apps` / `set_ha_app` MCP tools are gone; the virtual IP, the stand-in dashboard,
`vipSync`, **Move virtual IP here**, cluster shares and `GET /cluster/local` (shrunk) are
kept as planned. Steps 1–6 are implemented; the "Verify on a test cluster" section still
needs real VMs. (Originally planned 2026-12-07; no HA apps were in use, so this was a single
release with no conversion step.)

## Scope

**Remove:** HA apps (shared / replicated / synced), the cluster watcher, lock files,
replica/sync transfer, `compose.x27-ha.yml`, `.x27-ha`, `ha-local.json`, `.x27-replicas/`,
the HA UI, MCP tools `list_ha_apps` / `set_ha_app`.

**Keep:** virtual IP (keepalived, VRRP unicast, priorities, failback), stand-in dashboard,
`vipSync` (main node state copied to members every minute), **Move virtual IP here**
(switchover), cluster shares, cluster secret, `GET /cluster/local`, `POST /cluster/release`.

## Where HA and the virtual IP touch

The HA runtime is all in `internal/cluster/watch.go`; the VIP code never calls into it. The
only coupling points:

1. `switchover()` (`dashboard/internal/api/cluster.go`) calls `/cluster/handoff` on the holder
   first. Drop that step; keep release → wait for target → release off.
2. Failback default in `web/js/views/cluster.js` depends on `cl.state.apps.length`.
3. `GET /cluster/local` returns HA app status, but `mainUp()` (`api/server.go`) and
   `members()` use it as a liveness check. Keep the route, shrink the response.
4. `net.ipv4.ip_nonlocal_bind=1` in `files/system/usr/lib/sysctl.d/60-x27-homelab.conf`
   exists for "ports only on the virtual IP".

## Steps

### 1. Go backend (`dashboard/`)

Delete:
- `internal/cluster/watch.go`, `internal/cluster/lock.go`, `internal/cluster/check.go`
- `internal/docker/ha.go` (check nothing else uses `ComposeConfig` / `ParseComposeConfig`)
- `internal/backup/snapshot.go`, `internal/backup/sync.go` + their `_test.go`
  (self-contained; `move.go` doesn't depend on them)

`internal/cluster/cluster.go`:
- Remove `HAApp`, `Data*` consts, `DefaultInterval`, `DefaultSyncInterval`, `Copies`,
  `ValidateApp`, `State.App()`, `State.Apps` (+ its `normalize` line). Update package comment.
- Old `cluster.json` with `"apps"` still loads (unknown field ignored, dropped on next save).

`internal/api/cluster.go`:
- Remove `haGuard`, `errHAElsewhere`, `haActions`.
- Remove routes: `GET /docker/stacks/{name}/config`, `POST /docker/stacks/{name}/files`,
  `POST /docker/stacks/{name}/ha-remove`, `POST /cluster/apps/{name}/push`,
  `/cluster/snapshot/{in,out}`, `/cluster/sync/{need,in}`, `/cluster/handoff`,
  `/cluster/handoff/done`, all `/api/cluster/apps*`.
- Remove `checkApp`, `makeHA`, `writeFiles`, `syncApp`, `appLoop`, `appMu`, `countingReader`,
  `go c.appLoop()`.
- `clusterRoutes`: no `cluster.Start(...)`; `GET /cluster/local` returns
  `{host, enabled, holds, releasing, rev}` built from `vip` + `cluster.Load()` (keep field
  names). Move `LocalStatus` into `internal/cluster` without `Apps`.
- `clusterPeer`: allow-list is only `/cluster/local`; drop the push prefix check.
- `switchover()`: drop the handoff call and notes.
- `DELETE /api/cluster/shares/{name}`: drop the "HA app keeps its data on…" check.

`internal/api/local.go`:
- Remove the block that fills `HA.Here` / `HAState` / `HADetail` / `HALock` / `HAReplicaAt`
  (~line 518) and both `haGuard` calls (~574, ~625).

`internal/docker/stacks.go`:
- Remove `Stack.HA*` fields, `HA: ReadHA(dir)`, the `HAOverride` handling in actions.
- `pause` action: remove if no UI/MCP caller remains.

Optional tiny cleanup (in `internal/migrate`): delete `ha-local.json` and an empty
`~/docker/.x27-replicas/` if present. Not needed since no HA apps were ever used.

### 2. MCP (`internal/tools/registry.go`)
- Delete `list_ha_apps` and `set_ha_app`.
- `set_vip` failback description: drop the HA sentence.
- `vip_switchover` description: "Move the virtual IP to another member on purpose."
- Fix `tools_test.go` if it lists/counts tools.

### 3. Web UI (`dashboard/web/`)
- `js/views/cluster.js`: remove the HA apps section, dialogs, checks, push/replica status;
  failback default `v.address ? !!v.failback : true`; switchover confirm text without apps.
- `js/views/docker.js`: remove "HA · standby copy" badge, Start refusal, `haState`/`haDetail`,
  "Make highly available…".
- `js/views/dockerhub.js`, `style.css`: remove HA labels/classes.
- `js/app.js`: redirect any HA-specific hash to `#/settings/cluster`.

### 4. OS image files
- `files/system/usr/libexec/keepalived/dashboard-notify`: drop "The dashboard starts and stops
  HA apps on its own" from the comment. `dashboard-check`: unchanged.
- `files/system/usr/bin/docker-compose-update`: remove `ha_elsewhere`, its call, and the
  override in `compose_files`. (Nice to have: skip folders with `.moved-to`.)
- `60-x27-homelab.conf`: keep `ip_nonlocal_bind=1` (harmless, lets users publish on the VIP
  themselves) and reword the comment — or remove it for a smaller system change.
- `recipes/common.yml`: keep `keepalived`, `nfs-utils`, `cifs-utils`.

### 5. README
- Settings list: remove the HA link.
- Cluster / Virtual IP: drop "and your HA apps", the failback paragraph about out-of-date
  copies; switchover just moves the address.
- Cluster shares example: drop "or replicated if it's an HA app" and "or failing it over".
- Delete the "High-availability apps" section.

### 6. Tests
- Delete HA cases in `internal/cluster/cluster_test.go` (`TestCheckData`, override, lock,
  `ValidateApp`). Keep `Priorities`, `Self`, share `Targets`/`OnAll`, `ForMembers`/`Public`.
- Add: `cluster.json` with `"apps"` loads and drops it on save; `clusterPeer` 404s
  `/cluster/snapshot/in`; `GET /cluster/local` still has `holds`/`enabled`.
- Run in a container: `go vet ./... && go test ./...`, then `deadcode`/`staticcheck` for
  leftovers. `grep -rniE 'HA app|x27-ha|replicat|synced|haState' dashboard/ files/ README.md`
  should come back empty.

## Verify on a test cluster (2–3 VMs)
1. Set up the virtual IP with 2+ members; dashboard reachable on the VIP.
2. Switchover both ways; stand-in comes up; no flapping.
3. Failback on: stop the first member's dashboard → address moves, then returns.
4. Stand-in member: Cluster page read-only, fleet shows main node up/down correctly (`mainUp`).
5. Cluster shares add/remove still work.

## Size
Roughly 3,500–4,000 lines removed (Go ~2,500, JS ~600, README ~50), under 100 added.
