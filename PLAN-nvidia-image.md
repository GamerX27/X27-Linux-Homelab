# Plan: an NVIDIA variant of X27-Linux Homelab

Status: **planned, not started** (written 2026-12-09). This file is for the coding agent that
does the work later (Claude Code or Mistral Vibe). Read it from top to bottom before you change
anything, then work through the phases in order. Tick the boxes as you go, and put anything you
learn that changes the plan into the **Findings log** at the end.

---

## 1. Goal

Publish two new images for machines with an NVIDIA card:

| Image | For | Based on |
|---|---|---|
| `ghcr.io/gamerx27/x27-linux-homelab-nvidia` | Bare metal with an NVIDIA card | `recipe.yml` |
| `ghcr.io/gamerx27/x27-linux-homelab-vm-nvidia` | A VM (Proxmox/KVM) that gets an NVIDIA card through **PCIe passthrough** (VFIO) | `recipe-vm.yml` |

Inside the OS both work the same: to the guest, a passed-through card is a normal PCIe GPU, so it
needs the same driver, module signing and toolkit as on bare metal. The NVIDIA parts are written
once (shared module files) and used by both recipes. Each works like its base image, plus:

- The NVIDIA driver (**open kernel module**) is built into the image, so it works on first boot
  and survives updates, because each update ships a module built for that update's kernel.
- The **NVIDIA Container Toolkit** is installed and Docker already has the `nvidia` runtime, so
  the dashboard's catalog marks the GPU as usable and Jellyfin/Immich get NVENC/CUDA without any
  manual steps (the dashboard already supports this, see section 3).
- `nvidia-smi` and `nvtop` work on the host.
- It has the same channels (`:stable`, `:testing`), signing, autoupdate, boot fallback and dnf
  guard as the other images.

Out of scope for the first version (see phase 7):
- NVIDIA vGPU / GRID (splitting one card between several VMs): needs NVIDIA's licensed vGPU
  driver on the host and in the guest. Only full-card passthrough is planned.
- The legacy closed driver for cards older than Turing (GTX 10xx and older).
- Desktop/graphics parts (X11/Wayland libraries, Vulkan ICDs beyond what the toolkit needs).

## 2. Constraints from this repo (don't break these)

| Where | What it means for the NVIDIA image |
|---|---|
| `recipes/common.yml` | Runs a **full `dnf5 upgrade` after the hardware modules**, which installs a newer kernel and removes the old one. A kernel module built *before* that step targets a kernel that won't be in the image. The module must be built **after** the upgrade, against the one kernel left in `/usr/lib/modules`. |
| `recipes/common.yml` | The image must end with **exactly one kernel with an `initramfs.img`**. The step checks this. |
| `recipes/recipe-vm.yml` | **Removes every `*-firmware` package** and CPU microcode (no hardware in a VM). A passed-through card is real hardware: the open module needs NVIDIA's **GSP firmware**. The NVIDIA step runs after the removal, so it must (re)install the firmware it needs and the build must check the GSP files exist. Keep `qemu-guest-agent`. |
| `recipes/common.yml` (last steps) | The **dnf guard** must stay the last dnf step, and `signing` the last module. |
| `.github/workflows/build.yml` | Builds run weekly (Sunday 22:00 UTC) from a daily base mirror. `bare-metal` and `vm` jobs call `build-image.yml`. GitHub only: every job is gated on `github.server_url`. |
| `build-image.yml` | Channel tags are copied from BlueBuild's tags using `.name` and `.image-version` from the recipe. A new recipe gets this for free. |
| `files/system/etc/containers/policy.json` | Lists each signed image repo **by name**. A new image repo must be added, or nodes refuse to update ("A signature was required"). |
| `files/system/etc/containers/registries.d/x27-linux-homelab.yaml` | Covers all of `ghcr.io/gamerx27`, so no change needed. |
| `files/system/usr/bin/channel` | `image_for` picks `-vm` or bare metal from the booted ref. It must also keep `-nvidia` (and `channel_of` must map it). |
| `scripts/release-notes.sh` | `IMAGES=(...)` lists the images in release notes. |
| `.github/workflows/iso.yml` | Matrix of images for installer ISOs. |
| Updates | Go through `rpm-ostree` (podman removed, so `bootc upgrade` doesn't work). Anything that relies on `bootc` only (e.g. `bootc` kargs handling) must be checked under rpm-ostree. |
| Fedora | Fedora 45 (`image-version: 45`), stock Fedora kernel, Secure Boot works today because the kernel is Fedora-signed. |

## 3. What already exists (no work needed, just verify)

The dashboard already handles NVIDIA end to end once the host has the driver and Docker has the
`nvidia` runtime:

- `dashboard/internal/hardware/hardware.go`: finds NVIDIA cards (PCI vendor `0x10de`) in
  `/sys/class/drm`, checks `/dev/nvidia[0-9]*`, reads names from `nvidia-smi`, and reports the
  problems "the NVIDIA driver isn't loaded" and "Docker has no nvidia runtime: install the NVIDIA
  Container Toolkit".
- `dashboard/internal/api/catalog.go`: asks Docker (`info.Runtimes["nvidia"]`) for the runtime.
- `dashboard/internal/catalog/catalog.go`: writes a `deploy.resources.reservations.devices`
  block with `driver: nvidia` into app compose files.
- Jellyfin (`apps/jellyfin`, NVENC + CUDA tone mapping) and Immich (`apps/immich`, CUDA ML and
  transcoding) already have NVIDIA variants.
- `nvtop` is already in the bare-metal recipe.

So the image work is: **driver + toolkit + Docker runtime config**. The dashboard needs only small
polish (phase 5).

## 4. Research summary (as of 2026-12)

### 4.1 Which kernel module

- **Open kernel module (`nvidia-open`)**: NVIDIA's default since the 560 series. Required for
  Blackwell (RTX 50xx) and newer, supported on Turing (RTX 20xx / GTX 16xx) and newer.
  **Use this.** A homelab NVENC card is almost always Turing or newer.
- **Closed module**: only needed for Maxwell/Pascal (GTX 9xx/10xx). Not supported on Blackwell.
  Leave it out for now (phase 7).
- Neither is in Fedora proper (only nouveau is), so the driver comes from a third-party repo.

### 4.2 Ways to get the module into a bootc image

| Option | How | Good | Bad |
|---|---|---|---|
| **A. ublue-os prebuilt kmods** (`ghcr.io/ublue-os/akmods-nvidia-open:<flavor>-45`, or BlueBuild's `type: akmods` module with `nvidia-driver: nvidia-open`) | Copy the prebuilt, signed `kmod-nvidia` RPMs from the akmods image and install them. Driver comes from negativo17. | Least work; widely used (Bazzite, Bluefin, Aurora); prebuilt daily. | Built for **ublue's cached kernel**, not ours. Our `dnf upgrade` moves the kernel past it, so the module would not load. BlueBuild says the akmods module is officially supported only on Universal Blue base images, not plain `fedora-bootc`. Ties us to ublue's kernel cadence and their signing key. |
| **B. Build the module ourselves, in the image, after the kernel upgrade** (recommended) | After common.yml's upgrade, install the driver from a repo and build the module for the exact kernel in `/usr/lib/modules` (akmods/kmodtool or DKMS), sign it with **our own** key, rebuild the initramfs. | Always matches our kernel; no dependency on ublue's schedule; our own Secure Boot key. Fedora CoreOS's proof of concept (`quay.io/coreos-devel/fedora-bootc-nvidia`, repo `github.com/coreos/fedora-bootc-nvidia`) does this with NVIDIA's DKMS packages. | More work. Fedora 44+ akmods refuses to run as root ("Not to be used as root"), so the build must run `akmodsbuild` as a non-root user or use DKMS / a plain `make` against the kernel headers. A new Fedora kernel can break the build for a while (happened with 7.0.x/7.1.x in 2026) → the weekly build fails instead of shipping a broken image, which is the safe outcome. |
| C. Install at runtime on the node | `rpm-ostree install akmod-nvidia` on each machine | Nothing to build. | Layering, breaks the "image is the system" model, and the dnf guard. **No.** |

**Recommendation: B**, with A kept as the fallback if B turns out too fragile. Build in a
separate BlueBuild **stage** (like the `dashboard` stage) so compilers and kernel headers don't end
up in the image, and only the signed `.ko` files / kmod RPM are copied in.

### 4.3 Driver repo for option B

Pick one in phase 1 (spike), in this order of preference:

1. **negativo17 `fedora-nvidia`** (`https://negativo17.org/repos/fedora-nvidia.repo`): what ublue
   uses; has `nvidia-kmod` sources, `nvidia-driver`, `nvidia-driver-cuda` (contains
   `nvidia-smi`, CUDA/NVENC libraries), and an open-module selection via
   `/etc/nvidia/kernel.conf` (`MODULE_VARIANT=kernel-open`). Follows NVIDIA releases quickly.
2. **NVIDIA's own CUDA repo for Fedora** (`developer.download.nvidia.com/compute/cuda/repos/fedora<NN>/x86_64/`):
   ships `kmod-nvidia-open-dkms` + `nvidia-driver`. Used by the Fedora CoreOS PoC. Can lag behind
   new Fedora releases.
3. **RPM Fusion nonfree** (`akmod-nvidia-open`, `xorg-x11-drv-nvidia-cuda`): pulls in more X11 bits.

Whatever is picked: the repo file must be **removed again** after install (same as Docker and
NetBird in common.yml), and the installed set must be checked with `rpm -q`.

### 4.4 Container toolkit

- Package `nvidia-container-toolkit` from NVIDIA's repo
  (`https://nvidia.github.io/libnvidia-container/stable/rpm/nvidia-container-toolkit.repo`), or
  Fedora's own packaging (`golang-github-nvidia-container-toolkit`, check the package name on
  F45). Also install the SELinux policy if it exists for F45 (`nvidia-container-selinux` /
  `nvidia-container-toolkit-selinux`).
- Docker runtime: `nvidia-ctk runtime configure --runtime=docker` writes `/etc/docker/daemon.json`.
  On an image, do **not** run it at build time into `/etc` blindly: ship the result as a file
  instead (see 4.6), because users may edit `/etc/docker/daemon.json` and `/etc` is merged on
  updates.
- CDI: since toolkit 1.18 the spec is generated at boot by `nvidia-cdi-refresh.service` into
  `/var/run/cdi/nvidia.yaml`. Enable it. Docker 28+ supports CDI too
  (`--device nvidia.com/gpu=all`), but the dashboard's compose blocks use `driver: nvidia`, which
  needs the `nvidia` runtime, so configure the runtime either way.

### 4.5 Secure Boot

- Today the images boot with Secure Boot because the kernel is Fedora-signed. A self-built NVIDIA
  module is **not** Fedora-signed, so with Secure Boot on it won't load.
- Plan: a **dedicated module signing key** for this project.
  - Private key: GitHub Actions secret `NVIDIA_KMOD_KEY` (never in git, never printed in logs).
  - Public cert: `files/system/usr/share/x27/x27-kmod.der` (DER), shipped in the image.
  - Sign each `.ko` with the kernel's `scripts/sign-file sha256 <key> <cert> <module>` from
    `kernel-devel` in the build stage.
  - The user enrolls the cert **once per machine**: `sudo mokutil --import /usr/share/x27/x27-kmod.der`,
    pick a one-time password, reboot, confirm in the blue MOK manager screen. Provide a helper
    command (`x27-nvidia enroll`, see phase 4) and document it.
  - Without Secure Boot nothing has to be enrolled.
- Rotating the key means every machine re-enrolls, so make the key long-lived (10 years) and back
  it up outside GitHub.
- The user creates the key and the secret (agents don't handle the private key). Give them:
  ```bash
  openssl req -new -x509 -newkey rsa:4096 -sha256 -days 3650 -nodes \
    -subj "/CN=X27-Linux Homelab kmod signing/" \
    -keyout x27-kmod.key -outform DER -out x27-kmod.der
  # x27-kmod.key -> GitHub secret NVIDIA_KMOD_KEY (keep an offline backup), x27-kmod.der -> repo
  ```

### 4.6 Other pieces

- **Blacklist nouveau**: `files/` → `/usr/lib/modprobe.d/x27-nvidia.conf` with
  `blacklist nouveau` and `options nouveau modeset=0`, and keep nouveau out of the initramfs.
  Kernel args (`rd.driver.blacklist=nouveau modprobe.blacklist=nouveau`) via
  `/usr/lib/bootc/kargs.d/*.toml` **only if** rpm-ostree applies them on upgrade (verify in the
  spike; if not, rely on modprobe.d + initramfs).
- **Initramfs**: after the module is installed, rebuild it in the image
  (`dracut --no-hostonly --kver "$KVER" --reproducible -f /usr/lib/modules/$KVER/initramfs.img`),
  with the nvidia modules **omitted** from the initramfs (load them late from the root fs; it
  keeps the initramfs small and avoids early-boot failures on a headless server). The
  `test -f /usr/lib/modules/*/initramfs.img` check must still pass.
- **`nvidia-persistenced.service`**: enable it (keeps the GPU initialised on a headless box, faster
  first NVENC start).
- **GSP firmware**: the open module needs the GSP firmware that ships in the driver package
  (`/usr/lib/firmware/nvidia/<version>/`). Check it's in the image.
- **Image size**: driver + CUDA userspace adds roughly 0.5–1.5 GB. The GitHub runner may run low on
  disk; `iso.yml` already uses `ublue-os/remove-unwanted-software`, add it to `build-image.yml`
  for this recipe if the build runs out of space.
- **`/etc/docker/daemon.json`**: the repo doesn't ship one today. Ship the NVIDIA runtime config
  as `/usr/lib/...` default + a small boot service that merges it into `/etc/docker/daemon.json`
  with `jq` only if the `nvidia` runtime isn't there yet (so user edits survive). Or, simpler, ship
  `/etc/docker/daemon.json` from `files/system/etc/` in the NVIDIA image only (ostree's 3-way `/etc`
  merge keeps a user's changed copy). Decide in phase 3; simpler is fine if no other image ships one.

### 4.7 GPU passthrough to a VM (the `-vm-nvidia` image)

What the guest image has to do is small; most of the work is on the hypervisor, which isn't
part of this repo. The plan documents the host side in the README so a user can set it up.

**Guest (this repo):**
- Same driver, signed module, toolkit and Docker runtime as bare metal (shared module files).
- Keep the NVIDIA GSP firmware despite the VM recipe's firmware removal (see section 2).
- No microcode, no `smartmontools`/`lm_sensors`, same as the VM image now. `nvtop` is useful,
  add it to the VM NVIDIA image.
- **Secure Boot in the VM:** Proxmox's OVMF with "pre-enrolled keys" has Secure Boot **on**, so the
  guest needs the MOK enrolment exactly like bare metal (`x27-nvidia enroll`, the MOK screen
  shows in the Proxmox console). An EFI disk without pre-enrolled keys has it off.
- The dashboard sees the card the same way (sysfs PCI vendor `0x10de`, `/dev/nvidia*`).
- `x27-nvidia status` should say when it runs in a VM (`systemd-detect-virt`) and give
  hints for passthrough problems: card not visible at all → passthrough not set up on the host;
  card visible but the driver fails (`dmesg`: `RmInitAdapter failed`, `fallen off the bus`) →
  check the host-side list below.

**Host (Proxmox; README section, not code):**
- IOMMU on in the BIOS (VT-d / AMD-Vi) and on the host kernel command line
  (`intel_iommu=on iommu=pt`; AMD has it on by default). Check the GPU is in its own IOMMU group.
- Bind the card (GPU **and** its audio function) to `vfio-pci` on the host and blacklist
  `nouveau`/`nvidia` there, so the host never takes it.
- VM settings: machine `q35`, BIOS `OVMF (UEFI)`, add the PCI device with **All Functions** and
  **PCI-Express** ticked; Primary GPU **off** (headless, the console stays on the virtual display).
- **Ballooning off**, because passthrough pins all VM memory. Give the VM enough RAM for the
  apps (Immich ML on CUDA wants several GB).
- Known hardware trouble: some cards have reset problems (VM restart needs a host reboot); large
  BAR / Resizable BAR can need `pci=realloc` or turning ReBAR off; consumer cards are fine on a
  Linux guest (the old "Code 43" problem was Windows-only).
- Only one VM (or the host) can use the card at a time.

## 5. Phases

### Phase 0: decisions for the user (ask before starting)

- [ ] Option B (build ourselves, own key) or A (ublue prebuilt kmods)? Recommended: **B**.
- [ ] Driver repo: negativo17 (recommended), NVIDIA CUDA repo, or RPM Fusion?
- [ ] Do the nodes that will get this image use Secure Boot? (Decides whether phase 4 is needed
      before the first release.)
- [ ] Which card(s) to test on? Must be Turing or newer for the open module.
- [ ] Is there a Proxmox host with a spare NVIDIA card to test passthrough on? Ship both images
      at once, or bare metal first and `-vm-nvidia` once passthrough is tested?
- [ ] Build the NVIDIA image every Sunday with the others, or only on demand at first?

### Phase 1: spike on this test server (Dev-Xlab)

Goal: prove the build works before touching the recipes. No GPU here, so this only proves the
module **builds and is signed** for the right kernel; loading it needs real hardware (phase 6).

- [ ] In a scratch folder (`~/test/nvidia-bootc/`), write a plain `Containerfile`:
      `FROM quay.io/fedora/fedora-bootc:45`, run the same upgrade as common.yml, then the module
      build. Build with `docker build --memory 4g` (the server has ~6 GB RAM, 2 cores; expect it
      to be slow).
- [ ] Confirm: one kernel in `/usr/lib/modules`, `nvidia.ko` (and `nvidia-modeset`, `nvidia-uvm`,
      `nvidia-drm`) present under that kernel's `extra/` or `updates/`, `modinfo -F signer` shows
      the test key, `depmod` ran, initramfs exists.
- [ ] Confirm `nvidia-smi`, `nvidia-ctk`, `nvidia-container-runtime` binaries are in the image.
- [ ] Note the akmods-as-root problem and which workaround worked (non-root `akmodsbuild` user,
      DKMS, or plain `make -C /usr/src/kernels/$KVER M=...`).
- [ ] Check whether rpm-ostree honours `/usr/lib/bootc/kargs.d/`.
- [ ] Measure the image size difference.
- [ ] Clean up: remove the test images and build cache you created (not anything else).
- [ ] Write the results into the Findings log.

### Phase 2: split common.yml so the module can go after the upgrade

- [ ] Split `recipes/common.yml` into:
  - `common.yml`: files, dashboard binary, Docker/NetBird/packages, systemd units (as now, up to
    and including the systemd module).
  - `common-finish.yml`: the dnf upgrade + single-kernel check, os-release, dnf guard, signing.
- [ ] `recipe.yml` and `recipe-vm.yml` use `from-file: common.yml` then `from-file: common-finish.yml`.
      **No behaviour change** for the existing images: diff the built images' package lists
      (`rpm -qa | sort`) before/after on a testing build to prove it.
- [ ] Move the upgrade step's kernel cleanup so a later module can be inserted between
      "upgrade" and "os-release". Simplest: put the upgrade at the top of `common-finish.yml` and
      let the NVIDIA recipe insert its module between a `common-upgrade.yml` and the rest. Pick
      whichever split keeps the recipes readable; three small files is fine.

### Phase 3: the NVIDIA recipes (bare metal and VM passthrough)

Write the NVIDIA step once as `recipes/nvidia.yml` (module list: driver, toolkit, files, services,
checks) and use it from both recipes. Build stage definitions can't be shared through
`from-file` in every BlueBuild version; if not, duplicate the stage block in both recipes the way
the `dashboard` stage is duplicated today.

- [ ] `recipes/recipe-vm-nvidia.yml`: like `recipe-vm.yml` (firmware removal, qemu-guest-agent),
      `name: x27-linux-homelab-vm-nvidia`, then the same order as below: `common.yml`, upgrade,
      `nvidia.yml` (which reinstalls the GSP firmware and checks
      `ls /usr/lib/firmware/nvidia/*/gsp*.bin`), the rest. Add `nvtop`.
- [ ] `recipes/recipe-nvidia.yml`:
  - `name: x27-linux-homelab-nvidia`, same `base-image`, `image-version: 45`, same `dashboard`
    stage as `recipe.yml`.
  - Same bare-metal modules as `recipe.yml` (smartmontools, nvme-cli, nvtop, lm_sensors, smartd).
    Consider moving those into a shared `baremetal.yml` so the two recipes can't drift.
  - `from-file: common.yml`, then the upgrade, then the **NVIDIA module step**, then the rest
    (os-release, dnf guard, signing).
- [ ] NVIDIA module step (one `containerfile` module, plus a build stage):
  - Build stage `nvidia-kmod` `FROM` the same base, does the **same upgrade** so it gets the same
    kernel, installs `kernel-devel-$KVER` + the driver's kmod source, builds the open module,
    signs it (key from a BuildKit secret, see below), outputs to `/out`.
  - Risk: the stage and the main image must end up with the **same kernel version**. Both run
    the upgrade minutes apart, so a kernel landing in between breaks it. Guard against it: in the
    main image, compare `ls /usr/lib/modules` with the version the stage built for and **fail the
    build** if they differ. (Alternative if this is flaky: build the module in the main image and
    remove `kernel-devel`/gcc afterwards with `dnf5 remove`, accepting a slightly messier image.)
  - Main image: install the driver userspace (`nvidia-driver`, `nvidia-driver-cuda` / `nvidia-smi`,
    `nvidia-persistenced`, no X11 extras), the toolkit + SELinux policy, copy the signed modules into
    `/usr/lib/modules/$KVER/extra/nvidia/`, `depmod -a $KVER`, rebuild initramfs, remove the repo
    files, `dnf5 clean all`, then `rpm -q` the packages and `modinfo` the modules.
- [ ] Signing key in CI: BlueBuild's GitHub action doesn't expose arbitrary build secrets the same
      way as cosign; find out how (phase 1/3). Options: write the key to a file in the checkout in a
      step before the build and `COPY` it only into the build stage (the stage isn't published, but
      **check** it doesn't leak into a layer of the final image), or use a BuildKit
      `--mount=type=secret`. The key must never end up in the published image or logs. Add a
      check in CI: `skopeo`/`podman` inspect the final image's layers for the key file.
- [ ] `files/system` additions (only for this image, so put them in a separate folder, e.g.
      `files/nvidia/`, and add a second `files` module in the NVIDIA recipe):
  - `usr/lib/modprobe.d/x27-nvidia.conf` (nouveau blacklist)
  - `usr/lib/dracut/dracut.conf.d/x27-nvidia.conf` (`omit_drivers+=" nouveau nvidia nvidia_drm nvidia_modeset nvidia_uvm "`)
  - Docker daemon.json / merge service (see 4.6)
  - `usr/share/x27/x27-kmod.der` (public cert)
- [ ] Enable `nvidia-persistenced.service` and `nvidia-cdi-refresh.service` (if present).
- [ ] `policy.json`: add `ghcr.io/gamerx27/x27-linux-homelab-nvidia` **and**
      `ghcr.io/gamerx27/x27-linux-homelab-vm-nvidia` with the same `sigstoreSigned` entry. This file is in **all** images, so ship it before the first NVIDIA
      release (or nodes can't switch to the new image).
- [ ] `channel`: `image_for` must keep **both** suffixes of the running image (`-vm`, `-nvidia`,
      `-vm-nvidia`), and `channel_of` must map all four names to the channel (strip `-nvidia`
      and `-vm`; careful with the order of the `${name/...}` replacements). Optionally a
      `channel --image nvidia|baremetal` switch to move a node between variants; at least
      document the `rpm-ostree rebase ostree-image-signed:docker://ghcr.io/gamerx27/x27-linux-homelab-nvidia:stable` command.
- [ ] `build.yml`: add `nvidia` and `vm-nvidia` jobs like `bare-metal` (and both recipes in the
      dispatch choices), and add them to the `release` job's `needs` / result checks. The
      release check today requires the two existing builds; decide whether a failed NVIDIA build
      should block the release (recommended: **no**, release the others and note the NVIDIA
      image was skipped, since a new kernel can break only the NVIDIA build).
- [ ] `release-notes.sh`: add `"nvidia:x27-linux-homelab-nvidia"` and
      `"vm-nvidia:x27-linux-homelab-vm-nvidia"` to `IMAGES` and include the NVIDIA driver version.
- [ ] `iso.yml`: add both images to the matrix.
- [ ] Push to the **testing** branch only. Let the GitHub build run. Fix until green.

### Phase 4: Secure Boot helper and the first-boot experience

- [ ] `files/nvidia/usr/bin/x27-nvidia` (with fish completion like the other commands):
  - `x27-nvidia status`: driver version, module loaded?, Secure Boot on?, our cert enrolled?
    (`mokutil --sb-state`, `mokutil --test-key /usr/share/x27/x27-kmod.der`), Docker runtime
    present?, `nvidia-smi -L`.
  - `x27-nvidia enroll`: runs `mokutil --import` with explanations, tells the user what to do at
    the blue MOK screen.
  - `--json` for the dashboard.
- [ ] A boot-time message (motd or journal + dashboard banner) when Secure Boot is on and the
      cert isn't enrolled, so "the NVIDIA driver isn't loaded" has a clear fix.
- [ ] Check `mokutil` is in the image (it's in the bootc base normally; `rpm -q mokutil`).

### Phase 5: dashboard polish (small)

- [ ] `hardware.go`: when the card is NVIDIA and the driver isn't loaded, say *why* if
      `x27-nvidia status --json` is available ("Secure Boot is on and the X27 module key isn't
      enrolled: run `sudo x27-nvidia enroll`"). On the non-NVIDIA images, suggest switching image
      ("This node has an NVIDIA card: switch to the NVIDIA image to use it").
- [ ] Show the driver version on the hardware/system page (`nvidia-smi --query-gpu=driver_version`).
- [ ] Add/adjust tests in `hardware_test.go` (the existing tests use a fake `/sys` + `/dev`).
- [ ] `go vet` and `go test` run in the build stage already; also run them locally in a
      container before pushing (`docker run --rm -v "$PWD/dashboard:/src:Z" -w /src fedora:45 ...`).

### Phase 6: test on real hardware

**VM passthrough** (Proxmox host with a spare Turing+ card, host set up as in section 4.7):

- [ ] New VM (q35, OVMF, ballooning off, card + audio passed through) installed from the
      `-vm-nvidia` ISO: `nvidia-smi` works, GSP firmware loaded (`dmesg | grep -i gsp`),
      `qemu-guest-agent` runs.
- [ ] With OVMF pre-enrolled keys (Secure Boot on): enrolment through the Proxmox console works.
- [ ] `docker run --gpus all ... nvidia-smi`, Jellyfin NVENC and Immich CUDA, as on bare metal.
- [ ] Rebase an existing `-vm` node to `-vm-nvidia` and back; `channel` keeps the `-vm-nvidia` image.
- [ ] VM reboot and full stop/start: the card comes back (catches reset problems).
- [ ] VM without the card passed through: boots normally, dashboard says no GPU, nothing hangs.

**Bare metal** on a spare machine with a Turing+ card (not on Dev-Xlab, which has no GPU):

- [ ] Fresh install from the ISO, Secure Boot **off**: `nvidia-smi` works, `docker run --rm
      --gpus all nvidia/cuda:<tag>-base-ubi9 nvidia-smi` works, dashboard catalog shows the GPU as
      usable, Jellyfin with NVENC transcodes (check `nvidia-smi` shows the ffmpeg process).
- [ ] Same with Secure Boot **on**: driver not loaded before enrolment, `x27-nvidia enroll`,
      reboot, MOK screen, driver loads.
- [ ] Rebase an existing bare-metal node to the NVIDIA image with `rpm-ostree rebase`, and back.
- [ ] An autoupdate across a kernel update: the new image has the module for the new kernel.
- [ ] The boot fallback: a broken update rolls back as on the other images.
- [ ] Immich ML on CUDA.

### Phase 7: later (not in the first version)

- [ ] NVIDIA vGPU (one card shared by several VMs), if a supported card and licence are ever used.
- [ ] Closed driver variant for Pascal/Maxwell cards (`-nvidia-legacy`) if anyone needs it.
- [ ] Merge to `main` → `:stable` once a few weekly `:testing` builds and one real node have been
      fine.
- [ ] README: a "NVIDIA images" section (who they're for, Turing+, Secure Boot enrolment, how to
      switch a node), a "GPU passthrough on Proxmox" how-to with the host steps from section 4.7,
      and update the "What's included" table.

## 6. Risks and what to do about them

| Risk | Mitigation |
|---|---|
| New Fedora kernel breaks the module build | The weekly NVIDIA build fails, nothing is published, nodes stay on last week's image. The other two images are separate jobs and still ship. Note in README that the NVIDIA image can lag a week behind. |
| Stage kernel ≠ image kernel | Hard check in the build (phase 3), fail instead of shipping. |
| Signing key leaks into the image or logs | Key only in the throwaway build stage or a secret mount; CI check on the final layers; never `cat`/`echo` it. |
| Secure Boot nodes boot without the driver | `x27-nvidia status` + dashboard message, documented enrolment. |
| VM image ships without GSP firmware (firmware removal) | Build check for `gsp*.bin` in `nvidia.yml`. |
| Passthrough fails for host reasons (IOMMU groups, card reset bug, ReBAR) | Out of our control; `x27-nvidia status` gives VM-specific hints, README lists the host checklist. |
| Two more images = longer Sunday builds, more ghcr storage | The jobs run in parallel; prune old `:<date>-<channel>` tags if storage grows. |
| Third-party repo unavailable during a build | Build fails, nothing published. Acceptable. |
| Image too big for the runner | Add `remove-unwanted-software`; keep CUDA userspace minimal (no full CUDA toolkit; apps bring their own CUDA in their containers). |
| ublue / negativo17 / NVIDIA change repo layout | Pin the repo URLs in one place in the recipe with a comment, re-check yearly. |
| Moving to Fedora 46 | Same as today (change BASES and the recipes), plus check the driver repo has F46 packages *before* switching. |

## 7. Rules for the agent doing this

- Follow `~/Xlab-Git/AGENTS.md`: Docker for local tests, no sudo (give the user the command),
  `--memory` on builds, clean up what you start, don't commit or push unless asked.
- Work on the `testing` branch; `main` only when the user says so.
- Never create, print or commit the private signing key. Ask the user to create it and add the
  GitHub secret.
- Keep the existing images' behaviour unchanged. Phase 2 must be a no-op for them; prove it.
- Comments in recipes follow the repo's style: say *why*, in plain sentences.

## 8. Sources

- Fedora: Enabling GPUs on Fedora with Image Mode (fedora-bootc), Fedora CoreOS PoC
  `quay.io/coreos-devel/fedora-bootc-nvidia`:
  https://discussion.fedoraproject.org/t/enabling-gpus-on-fedora-with-image-mode-fedora-bootc/170247
  (repo: https://github.com/coreos/fedora-bootc-nvidia, not read yet: read its Containerfile in phase 1)
- BlueBuild akmods module: https://blue-build.org/reference/modules/akmods
- Universal Blue akmods (prebuilt kmods, signing, consuming them): https://github.com/ublue-os/akmods/
- Fedora 44+ akmods-as-root failure in bootc builds:
  https://discussion.fedoraproject.org/t/building-akmod-drivers-into-bootc-image-with-fedora-44/190368
  and https://bugzilla.redhat.com/show_bug.cgi?id=2459819
- NVIDIA open kernel modules: https://download.nvidia.com/XFree86/Linux-x86_64/595.84/README/kernel_open.html
- NVIDIA Container Toolkit install + CDI:
  https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html,
  https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/cdi-support.html
- Fedora packaging of the toolkit (COPR note): https://copr.fedorainfracloud.org/coprs/g/ai-ml/nvidia-container-toolkit

Not verified yet (check in phase 1): exact ublue image name/tag for F45 (`akmods-nvidia-open:main-45`?),
whether negativo17 and NVIDIA's CUDA repo have F45 packages, the toolkit SELinux package name on F45,
and rpm-ostree + `kargs.d`.

## 9. Findings log

_Add dated notes here while working (what worked, what didn't, decisions the user made)._
