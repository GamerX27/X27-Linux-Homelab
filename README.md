# X27-Linux Homelab

A minimal, headless server OS for running Docker. The OS is a small read-only image that
updates itself; everything you run on it goes in containers.

Built with [BlueBuild](https://blue-build.org/) on Fedora's official
[bootc image](https://quay.io/repository/fedora/fedora-bootc), in two flavors:

| Flavor | Image | Recipe |
|---|---|---|
| Bare metal | `ghcr.io/gamerx27/x27-linux-homelab` | [recipe.yml](recipes/recipe.yml) |
| VM | `ghcr.io/gamerx27/x27-linux-homelab-vm` | [recipe-vm.yml](recipes/recipe-vm.yml) |

Both share [common.yml](recipes/common.yml).

**Contents:** [Install](#install) · [Channels](#channels) · [OS updates](#os-updates) ·
[Container updates](#container-updates) · [Dashboard](#dashboard) · [Integrations](#integrations) · [NetBird](#netbird) ·
[What's included](#whats-included) · [Good to know](#good-to-know) ·
[For maintainers](#for-maintainers)

---

## Install

### On a new machine

Get the installer ISO in one of two ways:

- **From CI:** Actions → **build-iso** → Run workflow, then download the ISO from the run's
  artifacts.
- **Locally** (needs Docker, sudo and 20 GB free):

  ```sh
  ./scripts/build-iso.sh        # bare metal → iso-out/x27-linux-homelab.iso
  ./scripts/build-iso.sh vm     # VM         → iso-out/x27-linux-homelab-vm.iso
  ```

Automatic partitioning uses ext4 on LVM. Custom partitioning still lets you pick something
else. Tick **Make this user administrator** for your user: you need it to log in to the
dashboard.

### On an existing Fedora bootc system

Rebase onto the image, reboot, then rebase again to switch to signed (verified) pulls:

```sh
sudo rpm-ostree rebase ostree-unverified-registry:ghcr.io/gamerx27/x27-linux-homelab:stable
systemctl reboot

sudo rpm-ostree rebase ostree-image-signed:docker://ghcr.io/gamerx27/x27-linux-homelab:stable
systemctl reboot
```

For a VM, use `x27-linux-homelab-vm` instead. For the testing channel, use `:testing` instead of `:stable`.

---

## Channels

Each machine follows one channel and only gets updates from it.

| Channel | Base | Use it for |
|---|---|---|
| `stable` | Fedora 45 | Everyday use. The default. |
| `testing` | Fedora 45 | Trying changes before they reach `stable`, and the next Fedora once it moves on. May break. |

Switch with `channel`:

```sh
channel                    # show the current channel
channel testing            # switch, then asks whether to reboot
channel stable --reboot    # switch and reboot right away
```

The dashboard does the same on a machine's **Updates** tab, or for several machines at once
from the **Updates** page (**Switch channel**). The switch applies after the reboot. Your data, containers and
settings stay; only the OS changes. To undo it, roll back (`sudo rpm-ostree rollback` or **Roll back** in the dashboard)
before the next update.

**Channels are tags now.** The images used to be tagged by Fedora version (`:45`, `:44`), with
separate `x27-linux-homelab-testing` images for `testing`. Those are no longer supported. A machine
still on one says so in `channel` and on its **Updates** tab (and its row on **Machines** says
end of life). Move it with `channel stable` (or `channel testing`) or the **Move to current
release** button on the **Updates** page, then reboot. A machine whose `channel` is too old to know about tags can be moved by hand:
`sudo rpm-ostree rebase ostree-image-signed:docker://ghcr.io/gamerx27/x27-linux-homelab:stable`
(`x27-linux-homelab-vm:stable` for a VM).

<details>
<summary>Image names and tags</summary>

All images are at `ghcr.io/gamerx27/`, signed, and rebuilt every Sunday at 22:00 UTC with all
updates. They build from a copy of Fedora's bootc image that is refreshed every day. `testing`
isn't rebuilt on a schedule, only when that branch changes.

| Channel | Bare metal | VM | Branch |
|---|---|---|---|
| `stable` | `x27-linux-homelab:stable` | `x27-linux-homelab-vm:stable` | `main` |
| `testing` | `x27-linux-homelab:testing` | `x27-linux-homelab-vm:testing` | `testing` |

Each build has these tags (shown for `stable`):

- `:stable` follows the channel. This is what `channel` uses.
- `:<date>-stable` (e.g. `:20261213-stable`) is one fixed build, for pinning or rolling back.
- `:latest` is the newest `stable` build.

Only `stable` gets [releases](#releases).

</details>

---

## OS updates

**By hand:** `sudo rpm-ostree upgrade`, then reboot. (Not `bootc upgrade`; see
[Good to know](#good-to-know).)

### Automatic updates

Off by default. Pick a schedule, and at that time the machine checks for a newer image. If
there is one, it installs it and reboots; if not, nothing happens.

```sh
autoupdate                       # interactive menu
autoupdate status                # schedule, next check, last result
autoupdate on daily 04:00
autoupdate on weekly sun 3:30am
autoupdate on monthly 15 11pm    # days 29-31 skip months that don't have them
autoupdate off
```

Times can be 24-hour (`04:00`) or 12-hour (`4am`, `3:30 PM`). If the machine is off at the
scheduled time, the check runs at the next boot. After the reboot, the machine checks that it
came up on the new image.

If an update doesn't boot — the machine freezes and its hardware watchdog resets it after
2 minutes, or someone power-cycles it — the next boot goes back to the previous image by
itself. The update is reported as failed (a Gotify message too), the previous image becomes
the default again, and the build that didn't boot is skipped; the next build installs as
usual. This covers updates run by the schedule, `autoupdate` and the dashboard, not a
hand-run `rpm-ostree upgrade` and reboot. A machine without a hardware watchdog (most VMs)
stays frozen until it's reset by hand; the fallback then applies all the same.

### Gotify messages

Optional. With a [Gotify](https://gotify.net) server, you get a message before the machine
reboots into an update, when it's back, and when an update fails. Nothing is sent when there's
no update.

In Gotify, create an app (**Apps → Create Application**) and copy its token, then:

```sh
autoupdate gotify https://gotify.example.com   # asks for the token, sends a test message
autoupdate gotify test                         # send another test message
autoupdate gotify show                         # show the stored URL and token
autoupdate gotify off
```

Nothing is saved if the test message doesn't arrive. The **Gotify messages** card on the dashboard's
**Updates** tab can do the same.

<details>
<summary>Example update message</summary>

```
X27-Linux Homelab 45 (2026-11-08) → X27-Linux Homelab 45 (2026-11-15)
Image: ghcr.io/gamerx27/x27-linux-homelab:stable
Digest: sha256:5f2e…
Packages: 12 upgraded, 1 removed, 1 added

Upgraded (12):
  kernel 6.17.3-300.fc45.x86_64 -> 6.17.5-300.fc45.x86_64
  ...

Rebooting now.
```

</details>

<details>
<summary>Where things are stored</summary>

- Schedule: `/etc/systemd/system/autoupdate.timer` (in `/etc`, so it survives updates). It runs
  `autoupdate.service`.
- Progress of the last update: `/var/lib/autoupdate/state.json`, output in `last.log` next to it.
  `autoupdate status` and the dashboard read these.
- Gotify URL and token: `/etc/autoupdate.conf` (root only).

</details>

---

## Container updates

`docker-compose-update` checks the images your containers use, lists the ones with a newer
version, and updates only what you pick.

```sh
docker-compose-update                 # looks in ~/docker
docker-compose-update /srv/stacks     # or another folder
```

Keys: `↑`/`↓` (or `k`/`j`) move, `Space` selects, `a` selects all, `Enter` updates, `q` quits.
Afterwards it offers to remove the old images. Set `COMPOSE_ROOT` to change the default folder.

| Where the container comes from | What an update does |
|---|---|
| Compose file (in the folder, or anywhere for a running container) | Pulls, then `docker compose up -d` |
| Portainer or other external stack | Pulls; redeploy in Portainer to apply |
| `docker run` | Pulls; can recreate it with the same settings (via [runlike](https://github.com/lavie/runlike)) |

The dashboard can do this too, for all your machines at once.

---

## Dashboard

A web UI for this machine and your other machines running the image. Off by default.

One machine is the **main node** and serves the UI. Others join it as **nodes**, and you
manage all of them from the same page.

### Set up

**1. On the main node:**

```sh
dashboard enable        # prints the address, e.g. https://192.168.1.10:9090
```

Log in with your Linux username and password; only users in `wheel` can. The certificate is
self-signed, so the browser warns once. `dashboard status` prints its fingerprint to compare.

**2. On each other machine:**

```sh
dashboard enable node   # prints a one-time pairing password
```

Then in the UI: **Add machine** (on the **Machines** page), enter its address (add `:port` if it isn't 9090) and the
password. To use the terminal on a node, your user needs an account in `wheel` there too.

> **Security:** anyone who logs in has root-level control. The image has no firewall, so keep
> the dashboard on your LAN or behind a VPN, never open to the internet.

### What you can do

**The sidebar is a list of things you want to do.** A machine is a filter, not a place: with a
single machine, nothing about machines shows at all. Each page keeps its own address, and the
`?node=<id>` in it always wins, so links and reloads land where they point. Old addresses
(`#/docker`, `#/nodes`, `#/system` and the old node tabs) still redirect to where those pages
went.

- **Home:** what needs you — offline machines, OS and app updates, apps with a problem — and
  then your apps as tiles with an Open button.
- **Apps:** every installed app on every machine, one flat list: one row per app (a compose
  project), with search, filters for running, stopped, problems and updates, and a machine
  filter. Click a row for the app's own page: Open, Start, Update, Restart, Stop, **Edit
  compose**, and the rest (back up now, [move to another machine](#moving-an-app-to-another-machine),
  remove) under **⋯**, with the app's containers and live logs inline — per container or for the
  whole app merged by time: search, follow, stdout/stderr, errors and warnings highlighted,
  download. Containers started outside the dashboard are grouped as "Other containers", one row
  per machine. A small **Advanced** row holds **Backups** (apps archived on a schedule or now,
  kept per app), **Images**, **Volumes & networks** and **Docker settings** (the Docker engine
  on or off), each on one machine at a time.
- **App store:** the store's apps as a grid of cards. Apps you have are marked **Installed**
  with a link to the app; when the store's version of an installed app changed, it gets an
  **Update** badge. With 2+ machines, an **Install on** picker sits in the page header.
  **Add your own app**, the first card, is the plain editor: write or paste your own
  `compose.yml` and pick the machine it goes on. See [Apps (compose stacks)](#apps-compose-stacks)
  for what happens on install, and the paragraph on store updates below. A line under the grid
  says where the machine's store came from and when it was checked, with **Check for updates**.
- **Files:** your home folder and network shares, like a desktop file manager: list or grid
  view with image thumbnails, a sidebar with Home, the shares and folders you pin,
  click/Ctrl/Shift to select, double-click to open, right-click for actions, keyboard (arrows,
  Enter, Backspace, F2, Delete, Ctrl+A, Ctrl+C/X/V), and drag onto a folder or breadcrumb to
  move (Ctrl to copy). Edit, upload, download, rename, delete, with the same permissions as
  over SSH; compress to zip, tar.gz or tar.zst and extract (see what's inside first, then pick
  where it goes and what happens to files that already exist), in the background with progress
  and Cancel. The **Network shares** section mounts NFS and SMB shares from a NAS under
  `/var/mnt` for your containers: add, test, mount, unmount, remove.
- **Updates:** the one page for OS and app updates, for every machine: which machine has an
  update, updating several at once, moving end-of-life machines to the current release,
  switching channel, and container image updates on all of them.
- **Machines:** one card per machine (status, CPU, memory, apps), with **Add machine** to pair a
  new one. A machine's page holds everything about that machine and nothing else:
  **Overview** (CPU, memory, disks, network, temperatures, uptime, OS version), **Updates**
  (the current OS image, an available update, the last update and its log; update or roll back,
  **automatic updates** on a schedule, **Gotify messages** about updates and failed backups, and
  the release channel), **General** (hostname, time zone, network time, and other services like
  smartd and the QEMU guest agent on or off), **Network** (IPv4 per connection, DHCP or static,
  gateway, DNS, undone after 2 minutes unless kept; the dashboard's addresses, port and
  certificate fingerprint; the SSH server; NetBird — the virtual IP is under
  [Cluster](#cluster)), **Users** (wheel and docker membership, login shell, password, lock,
  add and delete, and the boot services that set them for every user), **Logs** (the system
  journal, the kernel, or one service; filter, follow live, download), **Terminal** (a shell in
  the browser, as your user; if the connection drops or you leave the page, the shell and what
  runs in it keep going for 15 minutes, and the page reconnects with the output it missed), and
  **Export & import** (every app's config plus the server's own settings in one file, and
  restoring it here or on a new server). The **⋯** menu reboots or shuts the machine down. With
  a single machine, **Machines** opens that machine's page directly.
- **Settings** holds the pages that belong to no single machine, one menu on the left:
  **Cluster** (a [virtual IP](#cluster) with two or more member nodes and
  [shares mounted on every node](#cluster-shares)),
  **Integrations** (AI clients and API tokens), **Activity** (who changed what and when, on every
  machine or one: dashboard actions, API token (MCP) actions, logins and pairings, and whether each
  worked), and **Account** (picture, theme, logging out). Your sidebar picture comes from
  [Gravatar](https://gravatar.com): click your name (opens **Settings → Account**) and pick
  **Change…**. Only a hash of your email is stored.

**The App store updates apart from the OS.** The apps live in this repo's [`store/`](store/)
folder, not in the dashboard or the image. Every machine downloads the store from
`git.xlabsx27.com` (GitHub if that's down) 20 seconds after the dashboard starts and every
6 hours after that: the `main` branch on `:stable`, `testing` on `:testing`. So a new app or
a fixed template is a push to `store/`, with no image build and no reboot. A download is only
used after it passes the same check as the tests (every app loads and renders, and its
`store.json` format is one this dashboard reads); otherwise the machine keeps the store it
has and the App store page shows why. The image ships the store as it was at build time
(`/usr/share/x27/store`), used until the first download and when downloads fail. Downloads are
kept in `/var/lib/dashboard/store/` (`active/`, and `previous/` as a fallback). To follow a
fork, set `DASHBOARD_STORE_URL` (an archive URL with `{branch}`) in a drop-in for
`dashboard.service`. See [store/README.md](store/README.md) for adding an app.

**Store updates reach installed apps.** An install saves its answers (ports, folders, GPU) and
what the store wrote. When the store changes an app's template, an app whose compose file you
never edited is updated by itself as soon as the machine has the new store: the old files
are backed up in the app's folder, your `.env` keeps its values (new keys are added), a running
app is recreated, and the app page says what changed, with Undo. When an update also upgraded the
app's database (Immich v3 to v4), Undo stops the app and puts the old database back too; what was
added since is lost from the app, and the newer database is kept as `<version>.undone-<time>`. The
old one stays in the app's folder (`postgres/14.bak` for Immich) until you delete it, and the Undo
needs it. An app you edited isn't
touched: it shows a **Store update** with a side-by-side view of your file and the store's, and
you pick **Use store version** or **Keep mine**.

### Cluster

The **Cluster** page (under Settings) holds settings that belong to no single node. It's on the
main node (a member standing in for it shows it too, read-only).

#### Virtual IP

One extra address on your LAN that reaches the dashboard, whichever node is up. Pick a free
address in the same subnet as the members, and **two or more member nodes** in priority order. The first member
that's up holds the address; if it, or its dashboard, stops, the next one takes it within a few
seconds (VRRP through keepalived, unicast between the members).

- The main node doesn't have to be a member. Then the address lives only on other nodes, and
  whichever holds it shows the full dashboard there.
- A member that holds the address while it isn't the main node *stands in*: it serves the
  dashboard with the main node's certificate and the paired nodes, API tokens and cluster
  settings the main node last copied to it (every minute, to every member). Changes made there
  aren't kept. Logins are checked on that node, so your user needs an account there too.
  Taking the address, giving it up or failing restarts that member's dashboard (to stand in,
  or to stop); the health check passes while it comes back up, so the address can't flap
  between members — each move restarts a dashboard, which is what the check would otherwise
  see as an outage. A dashboard that never comes back still loses the address after two
  minutes.
- **Move back to the first member by itself** (failback) moves the address back once that
  member is healthy again. With it off, the address stays where it is until you use
  **Move virtual IP here** on a member: every other member gives the address up and the
  chosen member takes it.
- Members must be paired by their IPv4 address. Setting the address up makes the main node's
  certificate again so it includes it; browsers and MCP clients see a new fingerprint once.
- Removing a paired node that's a member takes it out of the members; a virtual IP left with
  fewer than two members is turned off. Turning the virtual IP off doesn't need the other
  members online: one that's off stops its keepalived when it answers again.
- A virtual IP set up before the Cluster page (main node + standby) becomes a cluster virtual
  IP with those two members when the main node starts.

#### Cluster shares

**Shared storage** is one NFS or SMB share mounted at the same `/var/mnt/<name>` on **every
node** (including nodes paired later) or on the nodes you pick. The main node adds it to each
node's [Network shares](#network-shares), where it shows as **Managed by Cluster** and can only
be changed here. Each node tests the share before mounting it; the page shows the result per
node, and a node that was off gets it when it's back (checked every 5 minutes and when a node
is paired). **Docker waits for this share at boot** is on by default.

Because the path is the same everywhere, a compose file works on any node:

```yaml
services:
  jellyfin:
    image: jellyfin/jellyfin
    volumes:
      - ./config:/config              # this node's own disk
      - /var/mnt/media:/media:ro      # cluster share "media", mounted on every node
    ports: ["8096:8096"]
```

Moving Jellyfin to another machine only carries `./config`; the media stays on the NAS.
Moving an app to a machine that doesn't have a `/var/mnt/<name>` it uses is refused. The compose
editor's **Insert share path** adds the line for a share.

### Moving an app to another machine

On its own page (under **Apps**), an app's **⋯ → Move to another machine** moves it with its
folder (`~/docker/<app>`) and the named Docker volumes it uses. The dialog first checks both
machines: how much it copies, that there's room, that the folder, volumes and ports are free on
the new machine, and what won't come along (bind mounts outside the app's folder, unnamed
volumes, volumes of other drivers).

The app is stopped while it's copied. The main machine streams it straight from one machine to
the other, without storing it. Then the app is started on the new machine, and its containers
are checked to see that they keep running. If it doesn't start there, the copy on the new
machine is removed and the app is started again where it was. The old copy is left stopped and
marked **moved to** the new machine. Remove it once the new one works, or tick **Delete it and
its data** in the move dialog to have it removed for you. A move in progress is lost if the
main machine's dashboard restarts.

### Apps (compose stacks)

An app is a folder in `~/docker/<name>/` with a `compose.yml`, the same folders
`docker-compose-update` uses. The Apps page also shows compose projects running from other
places.

- **App store:** pick an app (Jellyfin, Immich, Home Assistant, Paperless-ngx, Vaultwarden,
  Nextcloud, Forgejo, the *arr apps and more) from a grid with icons and descriptions, choose the
  machine, ports and folders (network shares are suggested), and install. The apps live in
  [`store/apps/`](store/apps/), one folder per app, and machines download the store from this
  repo (see above), so it changes without an OS update.
  - **Hardware acceleration:** the node's GPUs are detected the way
    [jellyfin-hw-transcoding.sh](https://github.com/serversathome/ServersatHome) does (render nodes
    under `/sys/class/drm`, the groups that own them, Docker's `nvidia` runtime). Jellyfin (the
    linuxserver image) gets the GPU and a ready `encoding.xml`: Intel QuickSync with full HDR tone
    mapping through linuxserver's `jellyfin-opencl-intel` mod, AMD VA-API, or NVIDIA NVENC with CUDA
    tone mapping. Immich gets the GPU for transcoding and runs machine learning on it (OpenVINO on Intel,
    CUDA on NVIDIA); turn on hardware transcoding in Immich's admin settings afterwards.
  - Ports that are already in use are refused before anything is written. Passwords the app needs
    are generated and kept in its `.env`.
  - **Forgejo** is your own Git server (SQLite, no database to run; Git over SSH on its own
    port, 2222 by default), in two versions: **Forgejo**, the newest release (17), and
    **Forgejo LTS**, the long-term support release (15, fixes only, supported until July 2027).
    The store moves each on to its next release. An LTS install can move up to the newest later,
    not back. **Forgejo Runner** runs Actions for either: create a runner in Forgejo
    (Site administration → Actions → Runners → Create new runner) and give the App store its
    UUID and token. Jobs run in the runner's own Docker (a `docker:dind` container), so a
    workflow can't reach the apps on the machine. The runner works with any Forgejo, not only
    one installed here.
  - The **\*arr stack** installs qBittorrent, Prowlarr, FlareSolverr, Sonarr, Radarr, Bazarr and
    Seerr together, sharing one data folder in the TRaSH layout (`torrents/` and `media/`), so
    finished downloads are hardlinked instead of copied.
  - Installing shows each step live: the image downloads with a progress bar, starting the
    containers, and checking that they stay up, with the log in the same dialog. Hiding it
    doesn't stop anything; the app's row keeps showing the progress.
  - **Add your own app** (the App store's first card, or **Add your own** on the Apps page) is
    the plain editor: write or paste your own `compose.yml` and pick the machine it goes on.
- **Saving** checks the file with `docker compose config` first and keeps the old version as
  `compose.yml.bak`.
- **Pull & recreate** and **Update** get newer images and recreate the containers. Data in
  volumes and bind mounts is kept. Updates run in the background, one at a time per node, with
  a live log.
- **Remove** runs `docker compose down`. Named volumes are kept, and the folder too unless you
  tick **Also delete the folder**.

### Export & import

**System → Export & import** puts a whole server in one `.tar.gz`:

- `docker/`: every app in `~/docker` with the files at the top of its folder (`compose.yml`,
  `.env` and so on, up to 1 MiB each). Tick apps to add their data (the whole folder) too;
  running ones are stopped while it's copied, then started again. Named volumes aren't included.
- `server.json`, with the parts you tick: **dashboard settings** (port, the
  backup schedule, and on the main node the paired nodes and API tokens), **network shares**
  (with their SMB passwords), **updates & Gotify** (the schedule, the Gotify server and token,
  which services are on), and **network & host** (hostname, time zone, NTP, IPv4 per connection).
- `README.txt`: what's inside and how to restore it by hand.

**The file holds secrets:** the apps' `.env` files, SMB passwords, the Gotify token and the
paired nodes' tokens. Keep it somewhere safe.

**Import** takes such a file and shows what's in it before changing anything. Pick the apps
(one that's already in `~/docker` is skipped unless you tick **Replace**, which writes the
exported files over it and keeps the rest), whether to start them, and which server settings
to apply. Network & host is off by default; an IPv4 change from it is undone after 2 minutes
unless you keep it on the System → Network page. The import runs in the background with a log, like
a backup. Files can't be written outside `~/docker`, symlinks are recreated as they were, and
files the exporting user owned become yours.

To restore the apps by hand:

```sh
tar -xzf <host>-export-<date>.tar.gz -C ~ docker/
cd ~/docker/<app> && docker compose up -d
```

### Network shares

**Files → Network shares** mounts NFS exports and SMB (Samba, Windows) shares on a node, for
containers that keep their data on a NAS. A share named `nas-media` is mounted at
`/var/mnt/nas-media`; give it to a container as a bind mount:

```yaml
services:
  jellyfin:
    volumes:
      - /var/mnt/nas-media:/media
```

- **Add share:** the server, the export path (NFS, with **Browse** to list them) or the share
  name (SMB), and for SMB the username and password. **Test** mounts it once and lists what's
  there; **Add and mount** does the same test first and saves nothing if it fails.
- **More options:** protocol version, read-only, **mount on first access** instead of at boot,
  and for SMB the user who owns the files on the node and their permissions (SMB has no Linux
  owners, so all files show up as that user).
- **Docker waits for this share at boot** (on by default): Docker starts after the share is
  mounted, so containers don't write into the empty folder underneath. If the server is down,
  Docker starts anyway once the mount gives up (up to 45 seconds). Applies from the next boot.
- A server that's down never stops the node from booting: that mount fails on its own, and the
  page shows **Failed** with the reason under **⋯ → Logs**.
- **Remove** unmounts it and deletes the mount and its stored password. The files on the server
  aren't touched. Unmounting fails while containers use the share: stop them first.
- To mount the same share on several nodes, add it as a [cluster share](#cluster-shares).

<details>
<summary>Where things are stored</summary>

- Each share is a systemd unit in `/etc/systemd/system/`, like `var-mnt-nas\x2dmedia.mount`
  (plus a `.automount` for mount on first access). They start with `# Managed by dashboard`;
  the page lists only those, and never touches `/etc/fstab` or units you wrote yourself.
- SMB passwords: `/etc/dashboard/smb/<name>.cred` (root only). The dashboard never shows them
  again, and AI clients can't see them.
- Docker's wait list: `/etc/systemd/system/docker.service.d/dashboard-mounts.conf`.
- By hand: `systemctl status 'var-mnt-nas\x2dmedia.mount'`, `findmnt /var/mnt/nas-media`.

</details>

### How an OS update runs

When you update from the dashboard, the main node runs the update and opens the **OS update**
page:

1. All selected nodes download the new image at the same time. Nothing restarts yet.
2. They reboot one at a time, the main node last. Each has to come back on the new image before
   the next one goes.
3. If a node fails, the update stops there. You choose **Reboot the rest** or **Leave them for
   later**.

The update keeps going if you close the page, and survives the main node's own reboot. When
the main node reboots, a [cluster member](#cluster) holding the virtual IP answers the
dashboard's address with its own empty update and no session; the update page keeps the real
update on screen, says who holds the address, and carries on by itself when the main node is
back. Reloading or leaving the page in that window lands on the login page until then.

### Commands

```sh
dashboard status        # on/off, mode, address, pairing, certificate fingerprint
dashboard nodes         # main node: list nodes
dashboard pair          # node: print a new pairing password
dashboard unpair        # node: forget the main node
dashboard port 9443     # change the port (default 9090)
dashboard disable
```

`status` and `port` are also on each node's **System → Network** page (Dashboard access), and a paired node's port under
**⋯ → Change port…** on the main page (the main node then follows it).

Settings are in `/etc/dashboard.conf`; certificate, nodes, sessions and API tokens in
`/var/lib/dashboard`.

---

## Integrations

The dashboard's **Integrations** page connects other programs to your homelab.

### AI clients (MCP)

AI programs that speak the [Model Context Protocol](https://modelcontextprotocol.io) (Claude
Code, Claude Desktop, LM Studio, Cursor…) connect to `https://<main node>:9090/mcp`. They can
look at every node: health, apps and containers, their logs, the journal, updates, channel,
services, NetBird, users, backups and network shares. Depending on the token's access, they can also start,
stop and update apps, and install OS updates or reboot.

There are no tools for files, the terminal or secrets: Gotify tokens, `.env` values and
passwords never reach a model. Changes go through the same checks as the dashboard, and
**Activity** under Settings (and the journal, `journalctl -u dashboard`) records each one with
the token's name.

| Access | Can |
|---|---|
| read | Look only: status, logs, updates, compose files |
| operate | Also start, stop, restart and update apps and containers, run backups |
| admin | Also OS updates, reboots, channel, services, users' groups, editing, removing and moving apps between nodes, mounting and unmounting network shares |


Under **Integrations**, create a token (it's shown once). The page then shows every command
below with the server's name, address and token filled in.

**Claude Code** connects over HTTP. The dashboard's certificate is self-signed, so Claude Code
has to trust it first:

1. Download the certificate from the Integrations page (or `https://<main>:9090/ca.pem`), check
   its fingerprint against System → Network → Dashboard access, and add it to one bundle that holds
   every dashboard's certificate. Run the `cat` again whenever you add or replace a certificate:
   ```sh
   mkdir -p ~/.config/homelab/certs
   mv ~/Downloads/homelab-<host>.pem ~/.config/homelab/certs/
   cat ~/.config/homelab/certs/*.pem > ~/.config/homelab/homelab-ca.pem
   ```
2. Trust the bundle in every terminal. `NODE_EXTRA_CA_CERTS` is read when Claude Code starts and
   holds one file, which is why it points at the bundle and not at one dashboard's certificate.
   This is needed only once, however many dashboards you add:
   ```sh
   echo 'export NODE_EXTRA_CA_CERTS=~/.config/homelab/homelab-ca.pem' >> ~/.bashrc  # bash/zsh
   set -Ux NODE_EXTRA_CA_CERTS ~/.config/homelab/homelab-ca.pem                       # fish
   ```
3. Add the server for every folder (`--scope user`; without it, it only exists in the folder you
   ran the command in):
   ```sh
   claude mcp add --scope user --transport http homelab-<host> https://192.168.1.10:9090/mcp \
     --header "Authorization: Bearer x27hl_…"
   ```
4. Start Claude Code from a new terminal and check `/mcp`. `UNABLE_TO_VERIFY_LEAF_SIGNATURE`
   means the certificate isn't trusted yet: `grep -c BEGIN $NODE_EXTRA_CA_CERTS` should count one
   per dashboard, and if the file is missing Node ignores it without saying so in `/mcp` (steps
   1–2). A terminal opened before step 2, and a Claude Code started from it, keep the old value:
   quit Claude Code and start it from a new terminal. `401` means the token is wrong or cut off (remove the server and add it again).

**LM Studio, Claude Desktop, Cursor** and other desktop apps are started from the menu, where
`NODE_EXTRA_CA_CERTS` isn't set, and a remote `url` entry has nowhere to put it. Run the server
through the [`mcp-remote`](https://www.npmjs.com/package/mcp-remote) bridge instead, which needs
Node.js on that computer. It uses the same `homelab-ca.pem` bundle, with an absolute path (`~`
isn't expanded in `env`):

```json
{
  "mcpServers": {
    "homelab-<host>": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://192.168.1.10:9090/mcp", "--header", "Authorization:${AUTH_HEADER}"],
      "env": {
        "AUTH_HEADER": "Bearer x27hl_…",
        "NODE_EXTRA_CA_CERTS": "/home/you/.config/homelab/homelab-ca.pem"
      }
    }
  }
}
```

In LM Studio that's Program → Install → Edit `mcp.json`. The alternative is to put the dashboard
behind your reverse proxy with a trusted certificate and use the plain URL + `Authorization`
header config.

A token acts as the user who made it, who has to stay in `wheel`; revoke it on the same page. The
server also offers prompts: `health_check`, `troubleshoot_app` and `plan_updates`.

> **Security:** an admin token is root on every node. Keep the dashboard on your LAN or VPN, give
> clients the least access they need, and set an expiry.

---

## NetBird

The [NetBird](https://netbird.io) VPN client is installed but off. To join your network:

```sh
sudo systemctl enable --now netbird
sudo netbird up                                   # prints a login link
sudo netbird up --setup-key <KEY>                 # or log in with a setup key
sudo netbird up --management-url https://netbird.example.com   # self-hosted server
netbird status
```

It stays connected across reboots and updates. `sudo netbird down` disconnects, and
`sudo systemctl disable --now netbird` turns it off. The dashboard's **System → Network** page does all
of this too: turn it on, connect with a setup key or a browser login, see the peers, disconnect.

Settings go in `/etc/sysconfig/netbird`, state is in `/var/lib/netbird`, logs with
`journalctl -u netbird`.

---

## What's included

| | |
|---|---|
| **Base** | Fedora bootc, no desktop. SSH on. Podman removed. |
| **Docker** | Docker CE from Docker's repo, with buildx and the compose plugin. On at boot. |
| **Commands** | `channel`, `autoupdate`, `docker-compose-update`, `dashboard` (off), `netbird` (off) |
| **Tools** | fish, `htop`, `git`, `wget`, `lspci`, `ncdu`, `zip`, `unzip`, NFS and SMB clients (`nfs-utils`, `cifs-utils`) |
| **Bare metal only** | `smartmontools` (smartd on), `nvme-cli`, `nvtop`, `lm_sensors` |
| **VM only** | `qemu-guest-agent` on; no hardware firmware or CPU microcode |
| **DNS-ready** | Port 53 is free for AdGuard Home or Pi-hole, with larger UDP buffers for DNS-over-QUIC |
| **Quiet console** | Only kernel errors on screen; the rest is in `journalctl -k` |

`/etc/os-release` names the build, e.g. `X27-Linux Homelab 45 (2026-11-08)`.

---

## Good to know

**Installing software.** The OS is read-only and replaced on every update, so `dnf` is turned
off. Run services in Docker. For a system package, add it to a recipe here and let CI rebuild.

**Docker without sudo.** Regular users (UID 1000+) are added to the `docker` group at boot.
To take someone out for good: `sudo gpasswd -d <user> docker`. Being in `docker` is effectively
root access.

**fish is the login shell** for every regular user. To go back to bash:
`sudo chsh -s /bin/bash $USER`. It stays that way.

**Port 53.** systemd-resolved's stub listener is off and `/etc/resolv.conf` points straight at
the upstream DNS servers, so a DNS container can use port 53.

**Use `rpm-ostree`, not `bootc`, for updates.** `bootc` needs Podman, which is removed, so
`bootc upgrade` and `bootc switch` fail. `bootc status` still works. bootc's own update timer
is turned off.

---

## For maintainers

### Releases

Every `stable` build publishes a [GitHub Release](../../releases) listing what changed: key
versions (kernel, systemd, Docker…), commits, and the packages upgraded, added or removed.

- `vYYYY.MM.DD`: the weekly Sunday rebuild
- `vYYYY.MM.DD.N`: builds from changes pushed in between

### Signing

Images are signed with cosign ([cosign.pub](cosign.pub)). The repo needs the private key as
the `SIGNING_SECRET` Actions secret.

### Trying the OS update page

`DASHBOARD_FAKE_OS=1 dashboard serve --dev` fakes a node with an update (download, a 15-second
reboot, done). `DASHBOARD_FAKE_OS=fail` makes it come back on the old image.

`DASHBOARD_FAKE_STORAGE=1 dashboard serve --dev` keeps network share mounts in memory, so the page
works without root or a NAS. A test against the server `fail.example` fails.

`DASHBOARD_FAKE_NETWORK=1 dashboard serve --dev` fakes one wired connection for the
System → Network page, with the same 2-minute revert.
