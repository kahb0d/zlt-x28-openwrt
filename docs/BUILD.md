# Building the native image

The X28 image has two halves, built in different places because of licensing:

| Half | Contents | Built where |
|---|---|---|
| **Open userspace** | OpenWrt 23.05.5 for `armsr/armv8` (aarch64, runs on the Cortex-A55): base system, netifd, **fw3 + iptables-legacy** instead of firewall4, dnsmasq, dropbear, LuCI | GitHub Actions (`.github/workflows/userspace.yml`) or locally, with [`tools/build/userspace.sh`](../tools/build/userspace.sh) |
| **Vendor half** | stock 4.19 kernel and its 146 modules, the modem/cellular/Wi-Fi binaries, and four 19.07 compatibility libraries | **locally only**, from the unit's own backup (assembly pending; see [#74 input audit](research/native-image-readiness.md)) |

> **Use the flasher.** The image is built and flashed only with the [x28-flasher](https://github.com/mralinp/x28-flasher) application. This page explains how it is made; it is not a manual procedure.
>
> **Current state, 2026-11-10 (`v0.78.0`):** the assembly is no longer pending. Each release publishes one `x28-assembly-vX.Y.Z.tar.gz`, and since v0.75.0 the Image workflow builds the general image from it in CI and attaches `x28-native-image.tar.gz` and the sysupgrade tarballs ([below](#getting-an-image-from-the-x28-flasher-wizard-285), [sysupgrade-design](research/sysupgrade-design.md#release-flow-for-signed-images)). A local image is assembled from the bundle and your backup by the [x28-flasher](https://github.com/mralinp/x28-flasher) (`tools/build/` there; private for now, so the exact flasher commands here are `TODO(verify)`). The text below was written step by step from 2026-10-29 and some commands name the old `tools/` paths. The pipeline is `userspace.sh` (CI) →
> `stage_native.py` → `first_boot.py` → `package_ubi.py` (offline container) → a guarded `slot_entry.py` flash to slot A
> ([RECOVERY](RECOVERY.md)). The sections below are in the order the pieces were built and keep their dated notes;
> older statements such as "no WAN interface, DHCP server or web service" describe that day's profile, not today's. The
> image now ships: the `x28-*` packages, LuCI, `dnsmasq` (`dnsmasq-full` with ipset since #230), the firewall, Wi-Fi, LEDs, the modem stack at boot,
> `S95done` (overlay persistence), an empty root password (SSH key-only on port 22) and `x28-bootok`. Sections
> [#122](#live-lan-dhcp-and-front-leds-on-slot-a-122), [#143](#root-password-and-overlay-persistence-143) and
> [#145](#boot-tries-reset-and-ssh-on-port-22-145) are the most recent.

**Vendor files never go into the repo, CI, caches, artifacts or secrets.** The repository is public, the files
are proprietary, and they only match this unit's firmware build ([FIRMWARE-INVENTORY.md](FIRMWARE-INVENTORY.md)).

## Open userspace

`userspace.sh` downloads the official 23.05.5 ImageBuilder, checks it against a pinned SHA-256, and assembles
a rootfs from prebuilt packages (no compiling; a few minutes). Package choices, from the firmware inventory:

- `-firewall4 -nftables -kmod-nft-offload`, `+firewall iptables-legacy ip6tables-legacy`: the stock kernel has
  no `nf_tables`, and fw3 fits its iptables modules (gaps: no `ip6table_raw`, `xt_hashlimit` or flow offload).
- LuCI from parts (`luci-base`, `luci-mod-admin-full`, `luci-theme-bootstrap`, `luci-app-opkg`, `uhttpd`,
  `rpcd-mod-luci`), plus `luci-app-firewall` (it needs only `uci-firewall`, which fw3 provides), `luci-proto-ipv6`
  and `luci-proto-ppp` (#164). The kernel has PPPoE and `ip6tnl` (DS-Lite) but no `sit`, so 6in4/6rd don't work.
- The script fails if `firewall4` or `nftables` end up in the manifest.

The result includes armsr's 5.15 kernel modules (pulled in by package dependencies); the local assembly step
will replace them with the stock 4.19 ones.

First local build (2026-10-23, emulated x86_64 on an M-series Mac, 5.5 min): **177 packages**, a 4.7 MB
`openwrt-23.05.5-armsr-armv8-rootfs.tar.gz`. Included: `firewall` (fw3), iptables 1.8.8 in legacy mode
(`iptables-zz-legacy`, `ip6tables-zz-legacy`, `xtables-legacy`), `netifd`, `dnsmasq`, `dropbear`,
`procd`, musl `libc 1.2.4` and LuCI (`luci-base`, `luci-mod-admin-full`, `luci-theme-bootstrap`,
`luci-app-opkg`, `luci-app-firewall`, `luci-proto-ipv6`, `luci-proto-ppp`, `uhttpd`, `rpcd`). No `firewall4` or `nftables`. Also present and to be replaced: the armsr
5.15 kernel and 86 `kmod-*` packages. ImageBuilder also writes armsr disk images (`*-combined.img.gz`,
`*-rootfs.img.gz`) that the X28 does not use.

### In CI

The workflow runs on pull requests that touch `tools/build/` or the workflow, and on manual dispatch
(Actions → userspace → Run workflow). The artifact `x28-userspace-23.05.5` holds the rootfs tarball, the
package manifest and `sha256sums`.

### Locally

On Linux x86_64, on a **case-sensitive** filesystem (ImageBuilder refuses others), with the usual OpenWrt
host tools (`build-essential`, `libncurses-dev`, `zlib1g-dev`, `gawk`, `git`, `gettext`, `libssl-dev`,
`xsltproc`, `rsync`, `wget`, `unzip`, `python3`, `python3-distutils`, `file`, `xz-utils`, `zstd`):

```bash
tools/build/userspace.sh out
```

On an Apple Silicon Mac, in an emulated x86_64 container. `WORK` must stay inside the container, because the
Mac's APFS volume is case-insensitive; only the output goes to `private/build/out`:

```bash
docker run --rm --platform linux/amd64 -e WORK=/tmp/work -v "$PWD:/repo:ro" -v "$PWD/private/build:/b" ubuntu:22.04 \
  bash -c 'apt-get update && apt-get install -y build-essential libncurses-dev zlib1g-dev gawk git gettext libssl-dev xsltproc rsync wget unzip python3 python3-distutils file xz-utils zstd curl ca-certificates && /repo/tools/build/userspace.sh /b/out'
```

## Native-image readiness (2026-10-29, #74)

The [offline audit](research/native-image-readiness.md) verifies the actual local outputs and this unit's
stock inputs. The generic images are not X28 flash images: rootfs images decode to 104 MiB, combined
disk-image gzip members to 243,564,032 bytes, while `rootfs_a` is 64 MiB UBI with a current 31,490,048-byte
`rootfs` volume. The modern tarball has 100 modules for 5.15.167; the stock kernel requires its 146
4.19.205 modules. Vendor bring-up components and compatible module/package/autoload integration are
still needed. The stock boot image can remain unchanged.

The [bounded recovery test](research/changed-page-restore-result.md) has passed; no repeat recovery
drill is proposed. Next is case-sensitive local assembly with selected vendor files, an explicit
network/key-only access and overlay policy, and removal of the effective stock cross-slot clone path.
The stock certificate describes the original SquashFS; changed-content enforcement remains unresolved.
Exact slot selection/reversal and an image-specific deployment operation need review before first-A use.
No existing build output is approved to flash. The local Docker daemon was unavailable during the audit; no assembly or device operation was
performed then. The later private staging result below is still not a bootable image.

## Private staging archive (#76)

`tools/build/stage_native.py` now creates the first **non-flashable** assembled archive. It works
archive-to-archive, preserving case without extracting onto macOS. Run locally with this unit's
verified inputs; do not upload proprietary inputs/outputs into CI:

```sh
python3 tools/build/stage_native.py \
  --stock private/firmware/20261021/rootfs-b-system.tar.gz \
  --modern private/build/out/openwrt-23.05.5-armsr-armv8-generic-rootfs.tar.gz \
  --ipk private/third-party/openwrt-23.05.5/dl/alsa-lib_1.2.9-1_aarch64_cortex-a53.ipk \
        private/third-party/openwrt-23.05.5/dl/libstdcpp6_12.3.0-4_aarch64_generic.ipk \
  --output private/build/native-stage-NEW
```

Output must not exist. `NOT-FLASHABLE`, `manifest.json` and `rootfs-staging.tar.gz` record the result;
`INCOMPLETE` remains if output creation fails. Input hashes describe the exact bytes parsed. The tool
does not authenticate arbitrary input archives: verify originals/build/package checksums beforehand.
It is a local staging tool, with no SSH, USB or flash entry. Outputs contain proprietary code and must
stay under `private/`. The gzip archive is not a UBI image; its byte hash can vary between builds due
to gzip timestamps. The manifest records content provenance, not a claim of bit-reproducible packaging.

The tool preserves modern core files, replaces module/autoload files and kernel/kmod package records
with stock 4.19.205 equivalents, and adds the ten previously link-tested vendor binaries with their
missing ELF library dependencies. Modern libraries are reused by exact requested filename, retaining
the established four older compatibility libraries where names differ. Stock library symlink chains
are preserved. Existing conflicting extra-package files, selected vendor roots, unsafe member paths,
duplicate normalized names, link escapes and merged descendants below non-directories are refused.
Absolute rootfs symlinks remain root-relative links; the tool never follows them into the host.

No stock init scripts or enable links are imported. All `lib/upgrade/*` paths and any
`zmtk_boot_done` path are removed from staging, including generic upgrade helpers; normal sysupgrade
is deliberately unavailable. Kernel package scripts are stored as metadata, never executed. This
removal is not a whole-program proof that no remaining binary can write flash. A future effective
boot tree, overlays and activation paths still require review.

### Observed staging result (2026-10-29)

Private output `private/build/native-stage-76-final/` contains 146 matching stock modules and 24
vendor-closure entries. Its archive SHA-256 is
`58ef3b127f3aa766b63f9d840fcf1d713f2383ab5c294a4ccf88aa719c4ad890`.
Nine synthetic tests pass on Python 3.9 and 3.14, including merged-link/path conflicts and selected-root
symlink terminal collisions. CI runs these using synthetic archives only. The actual output was
extracted in an isolated, network-disabled temporary Linux filesystem: all manifest file hashes and
links matched; `xt_DSCP.ko` and `xt_dscp.ko` survived distinctly; no 5.15 modules or upgrade helpers
remained. Musl `--list` resolved all ten vendor roots and their relocations without executing their
entry points. No router access, firmware service, package hook or device operation was used.

**Remaining integration:** data-only extra-IPK extraction has not installed their control/status
records or executed maintainer scripts; vendor binaries likewise need reviewed package ownership.
Stock module records are transplanted, not evidence that all dependent firmware/config files are
present. Initial modem/mount/network/Wi-Fi activation, device-node/xattr policy, key-only management
access, fresh overlay policy, UBI packaging, signed-content handling and slot selection are unfinished.
The stage has no operational boot guarantee and must not be flashed or booted. Next work integrates
and validates those actual boot-tree requirements before producing a candidate image.

## First-boot management profile (#78)

`tools/build/first_boot.py` applies a narrow management policy to a verified #76 staging archive.
This is still **NOT-FLASHABLE**; it is not full hardware or boot integration.

```sh
python3 tools/build/first_boot.py \
  --stage private/build/native-stage-76-final \
  --public-key ~/.ssh/router.pub \
  --stock private/firmware/20261021/rootfs-b-system.tar.gz \
  --output private/build/native-management-NEW \
  --kmods private/kmods \
  --ipk private/feed-2/x28-ipset-kernel_4.19.205-x28_all.ipk private/feed-2/libipset13_7.17-1-x28-1_aarch64_generic.ipk \
        private/feed-2/ipset_7.17-1-x28-1_aarch64_generic.ipk
```

`--kmods` and `--ipk` are required, so every image ships WireGuard, Passwall2's TPROXY modules and `ipset` (#248); see
[the VPN set](#vpn-set-and-wireguard-in-the-image-230) for where they come from.

The public key is parsed as one plain Ed25519 or RSA key (RSA at least 2048 bits); options, private
keys, multiple lines and malformed blobs are refused. Comments are discarded. No private key or
password is read/generated/copied. The archive embeds the public key privately as mode-0600
`/etc/dropbear/authorized_keys`; public keys and per-unit output are not committed. Input archive
bytes must match the stage manifest and its `NOT-FLASHABLE` marker. Existing output is refused.

The profile writes static `192.168.70.1/24` on `eth0.3` (switch profile below; #86 replaced the earlier
`--lan-device` choice). SSH is port 22 (2222 on images before #145), restricted to LAN, with both password-auth options off and all shadow
password fields locked. There is no WAN interface, DHCP server, web service or modem/Wi-Fi service
activation. A laptop would need a compatible static address; no live network was changed here.
`eth1` in the private draft is **not a verified physical-port mapping**. Read-only observation of the
stock unit found `br0` using `eth0.1/.2/.3`, `eth1` and Wi-Fi/USB peers; it does not establish that
plain generic netifd initialization will program the switch or expose a working port.

Enabled startup links are limited to urngd, boot, system, sysctl, log, dropbear and network. Each
retained rc name must be a symlink to the exact corresponding executable regular init script; an
allowed basename pointing elsewhere is refused. Other rc links, board/default scripts, upgrade
helpers, previous SSH keys and `zmtk_boot_done` paths are removed. Normal inittab has no interactive
getty/askfirst entry. Packaged `lib/preinit/*failsafe*` hooks are removed and
`pi_preinit_no_failsafe="y"` is set. This intentionally removes normal OpenWrt failsafe recovery;
it does not establish USB/BROM or arbitrary-damage recovery. `/etc/rc.local` is a no-op and fstab
contains no shared-volume/swap entries. Stock vendor mount/restore init is not imported: that path
would create volumes and write shared NVRAM/config and cannot be enabled as an unreviewed default.

**Observed offline checks:** five synthetic tests pass on Python 3.9 and 3.14, covering malformed
keys/device injection, changed-stage identity, forbidden startup paths, exact rc targets, all-account
locks, failsafe removal, and output preservation. The private draft
`private/build/native-management-78-reviewed/` was extracted in an isolated network-disabled Linux
container. Target UCI parsed the generated network/Dropbear configuration and the effective startup
links/account locks matched the manifest. No SSH/network/vendor daemon was started. The prior #76
userspace CI build also passed after its merge.

**Still pending:** actual key authentication with locked root; kernel/driver/modem/mount/Wi-Fi
activation; physical switch setup; fresh overlay implementation; package registration; device nodes/
xattrs; UBI generation and inspection; signature-content behavior; safe slot selection/reversal.
The existing stock module autoload set and modern preinit/core boot still execute in a future boot;
removing service links is not a whole-system guarantee against hardware activity or flash writes.
Any later merged/overlaid tree must be rechecked for startup overrides. This profile must not be
flashed; a candidate requires the outstanding integration and separately approved device operation.

## Experimental UBI packaging (#80)

`tools/build/package_ubi.py` now packages a verified private management profile in Linux. It creates
SquashFS/XZ, a **fresh empty UBIFS overlay**, and a UBI container with this unit's observed volume
reservations. This is an offline packaging result, **not flash/boot approval**. Stock boot and signature
partitions are neither changed nor generated. No captured writable overlay is reused.

The assembly tools (`stage_native.py`, `first_boot.py`, `ab_guard.py`, `package_ubi.py`) and the tools Dockerfile now live in [mralinp/x28-flasher](https://github.com/mralinp/x28-flasher) (`tools/build/`, `tools/firmware/`); paths below are relative to that repo.

Build the local tooling image (public tools only), then run with networking disabled and private
inputs read-only. The output parent must exist and the output directory must not:

```sh
docker build -t x28-firmware-tools:ubi -f tools/firmware/Dockerfile tools/firmware
docker run --rm --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --tmpfs /tmp:rw,exec,size=768m \
  -v "$PWD/tools:/tools:ro" \
  -v "$PWD/private/build/native-management-78-reviewed:/profile:ro" \
  -v "$PWD/private/build:/out" x28-firmware-tools:ubi \
  python3 /tools/build/package_ubi.py --profile /profile --output /out/native-ubi-NEW
```

The tool verifies the exact profile hash and non-flashable marker, validates archive paths/link
ancestry before extraction, and refuses a case-insensitive scratch filesystem. SquashFS uses XZ,
262,144-byte blocks, root ownership, no xattrs, and one compression worker. `mkfs.ubifs` creates
only an empty tree with minimum I/O 4096, LEB 253952 and maximum 116 LEBs. `ubinize` uses PEB 262144,
minimum/subpage I/O 4096 and VID offset 4096 (data offset 8192), with dynamic volumes:

- ID 0 `rootfs`: 124 reserved LEBs / 31,490,048 bytes;
- ID 1 `rootfs_data`: 116 reserved LEBs / 29,458,432 bytes.

Outputs include `rootfs.squashfs`, `rootfs_data.ubifs`, `rootfs-experimental.ubi`, a full 64 MiB
`rootfs-a-experimental.bin` padded with `ff`, command/version provenance, `manifest.json`, and
**`NOT-FLASHABLE`**. `INCOMPLETE` remains if packaging/validation fails. Names describe intended
format/target, not permission to use a flash command. Package/build timestamps and UUIDs mean
byte-identical reproduction is not promised; record the actual manifest for each run.

The independent parser checks every populated EC/VID header CRC, fixed geometry/copy/compat fields,
image sequence agreement, both layout copies and all 128 volume-table records, refusing extra
volumes. Data LEBs must be contiguous/unique and inside the fixed reservation. It checks SquashFS
format/size, UBIFS superblock CRC and min-I/O/LEB/current/max geometry. It also compares the **entire**
reconstructed volume payloads to the actual generated filesystem files plus `ff` tails, including
non-superblock UBIFS data, then repeats inspection after whole-partition padding. Header inspection
alone is not full UBIFS validation or a kernel mount test.

### Observed packaging result (2026-10-29)

Private output `private/build/native-ubi-80-reviewed/` passed generation and independent checking:

| Item | Result |
|---|---|
| SquashFS `bytes_used` | 7,685,384; below the fixed rootfs volume capacity |
| SquashFS digest over `bytes_used` | `1934e74fbbea68df203b189da35d21fdcd6f6d3686a638de33beb0c4b5ae5f2d` |
| Populated data LEBs | rootfs 31; fresh overlay 13; layout copies 2 |
| Full 64 MiB padded-image SHA-256 | `72d8290b3753eff435e635cdfe882751623a551651e0ff28e30281bc6c0c6995` |
| Tools | squashfs-tools 4.6.1; mkfs.ubifs/ubinize mtd-utils 2.3.0 |
| Filesystem reconstruction | 1,209 regular files plus links match the private profile; 146 stock modules retained |
| Fresh overlay | UBI Reader extracted it with no user files; no captured settings imported |

Five synthetic tests pass on Python 3.9 and 3.14, including recomputed-CRC semantic corruption,
extra volume records, other-overlay-block corruption, invalid geometry/duplicate blocks, and
input-identity/existing-output rejection. CI needs no vendor inputs or external filesystem tools for
these tests. The actual build and independent unsquashfs/UBI Reader extraction ran in isolated,
network-disabled containers without executing image code or accessing the router.

The digest differs from the stock signed digest; this package does not resolve content enforcement
or create a vendor signature. Key login, physical Ethernet/switch initialization, vendor activation,
package ownership, device nodes/xattrs, actual fresh-overlay mount behavior, and slot selection/
reversal remain unproven. The next step is isolated runtime management validation and first-A boot
planning. There is no proposal to repeat the completed recovery drill or flash this artifact yet.

## Isolated packaged SSH authentication (#82)

The packaged Dropbear/dbclient pair now passes a runtime authentication test with root's password
field locked as `!`: a generated authorized Ed25519 key succeeds, a different key fails, and the
same key fails after the authorization file is emptied. No password is supplied. This settles the
narrow locked-account/key-authentication concern from #78 for these binaries on the container's
kernel. It is **not** a native X28 boot, actual management-key test or procd/network-service test.

```sh
docker run --rm --network none --read-only --cap-drop ALL \
  --cap-add SYS_CHROOT --cap-add SETUID --cap-add SETGID \
  --security-opt no-new-privileges --tmpfs /tmp:rw,exec,size=512m \
  -v "$PWD/tools/build:/tools:ro" \
  -v "$PWD/private/build/native-ubi-80-reviewed:/candidate:ro" \
  x28-firmware-tools:ubi python3 /tools/management_auth_test.py /candidate
```

The check requires Docker root and refuses an active non-loopback interface. Docker may expose
inactive default tunnel devices; those are allowed, but no interface except `lo` may be up. No
network-administration capability or host network is provided. The script verifies the candidate
SquashFS digest/non-flashable marker, extracts only into temporary scratch, parses the actual UCI
password/root-login/port/LAN settings and checks locked root. The test server uses the equivalent
`-s -g` authentication flags but overrides binding to `127.0.0.1:2222`; it does **not** start the init
script, netifd or any vendor daemon. `dbclient -y` trusts only the temporary test server's ephemeral
host key in this isolated namespace; that is not the policy for accessing the real router.

Client, wrong-client and host keys are generated in the scratch tree and deleted with it. The real
profile's public key is replaced **only in that temporary tree**; the private candidate is read-only,
and no user private key/password is accessed or stored. Client stdin is empty and each command has
a timeout. Every result is asserted, and the server is terminated in a finally block. The only remote
command is an `echo` marker inside the same scratch root. No firmware/vendor entry point executes.

Observed result against SquashFS digest
`1934e74fbbea68df203b189da35d21fdcd6f6d3686a638de33beb0c4b5ae5f2d`: **PASS** for authorized key,
wrong-key rejection, empty-authorization rejection and locked root. The tool emits a sanitized JSON
summary without keys; generated private keys never leave the temporary container filesystem.

Still unverified: this unit's actual public-key/client combination, full Dropbear UCI service startup,
procd/overlay boot, physical Ethernet/switch setup, vendor activation, signed-content acceptance and
slot selection/reversal. The candidate remains **NOT-FLASHABLE**. Next work targets effective first-A
boot/management behavior and exact slot policy, without another recovery-write rehearsal.

## Live management and slot prerequisites (#84)

The [read-only device check](research/live-native-boot-prerequisites.md) found the connected stock
switch path on VLAN 3 (`4 5t`), with `eth0.3` carrying traffic and draft-selected `eth1` lacking
carrier. The candidate currently lacks `swconfig` and the generic switch helper. It needs explicit
reviewed switch integration before the static LAN configuration can be considered reachable.
Stock B and all four selection records remain unchanged; a safe A-selection/reversal API is not yet
established. No setting or partition was changed. See the report for exact live/source evidence.

## Observed socket-4 switch profile (#86)

`first_boot.py` now also needs `--stock` (the case-preserving stock rootfs archive). It copies this
unit's stock `/sbin/swconfig` (SHA-256 `1fe11f5c9b3a5b04241d49ab689227869ca7d77d4a838fb01e9931954778179c`);
every `DT_NEEDED` entry already resolved in the staged tree (`libnl-tiny`, `libuci`, `libubox`,
`libgcc_s`, musl) and an unresolved library refuses the build. LAN is `eth0.3`. `/etc/config/network`
carries `switch0` with the table observed on stock in #84 (VLAN 1 `1 5t`, 2 `2 5t`, 3 `4 5t`, 4 `0 6t`,
each untagged port's PVID equal to its VLAN), and `/etc/init.d/x28-switch` (`S18`, before network)
runs `swconfig dev switch0 load network`, then reads back the enable flag, every VLAN's ports and
every PVID. A different `swconfig list` result, a failed load or any mismatch writes
`/tmp/x28-switch.failed` and exits non-zero. No vendor initializer, PHY (`mii_mgr`) or GPIO 24
write, no `lan_mgr`, modem or Wi-Fi start. **Since #639** the table is no longer pinned: `x28-switch` ships its own
`/lib/network/switch.sh` (`setup_switch`, called by `/etc/init.d/network` on start and reload and by S18), which runs
`swconfig dev switch0 load network` after checking the chip and that every VLAN holding a LAN socket (0, 1, 2, 4) also
carries a tagged CPU port (5t/6t); otherwise it refuses, writes `/tmp/x28-switch.failed` and leaves the running table.
After `load` it reads each VLAN's ports back and flags a difference the same way. `load` resets the switch, so every network
reload (a WAN edit too) briefly drops the LAN links, and a `load` that fails midway can leave a half-programmed table.
Not checked: VLAN ids and PVIDs against the `eth0.N` devices of `br-lan`, so renumbering a VLAN can still empty the bridge.
Network > Switch in LuCI applies on Save & Apply; its 90 s rollback restores the old config and the reload re-applies the
old table, but "Apply unchecked" has no net. The LAN IP/netmask is not part of this path. Rollback of a bad table: failsafe
or serial, or edit `/etc/config/network` over another port and `/etc/init.d/network reload`.

`x28_switch_lights` in the same library pulls GPIO 24 high, which switches the LAN port lights on; stock does the same once
after boot (its `/etc/tzscript/mt7531_eth_init.sh`). Only the boot script calls it, after `setup_switch` whatever the table's
result; a network reload still writes no GPIO. A failure is logged, not written to `/tmp/x28-switch.failed`.

**Observed offline checks (2026-10-29):** nine synthetic tests pass (Python 3.9), including the init
script run against a fake `swconfig` that rejects a wrong switch, a load failure and a drifted table.
The private output `private/build/native-management-86/` (archive
`b7feca9c4a3bf18443d06224a7cba5bd72e6ce3c5cab6b756df8184ee2bfd40b`) was packaged into
`private/build/native-ubi-86/` (SquashFS digest `e841e2d5f280429e27ea095bae99fc04124a232ed34fbfb2d739f1800b142a12`,
31 + 13 LEBs, padded image `9d433b66…`); the independent UBI check passed. In a network-disabled container
the image's musl loader resolved all `swconfig` libraries and the image's own `uci` parsed the network
config. The candidate stays **NOT-FLASHABLE**.

**Not verified:** the real `swconfig` against the real driver (output format of the `get` readbacks is
assumed from its source, not observed here), whether `load` sets PVIDs from `switch_port`, whether netifd's
built-in switch handler re-applies the same table after `S18` (idempotent in design, unobserved), cold-reset
persistence, and that socket 4 is the operator-labelled jack (operator-confirmed once, not independently
measured). Nothing was run on the router.

## Live LAN, DHCP and front LEDs on slot A (#122)

Applied by hand on the running slot-A unit (2026-10-29), then built into `first_boot.py`: the `br-lan` bridge,
an `S19dnsmasq` link (the staged default `dhcp` config already serves `lan`), `sbin/ujail` and its opkg files
removed, and `x28-leds` copied from `package/x28-leds/files` with an `S99` link. A real build against
`native-stage-76-final` passed `ab_guard`; without the modem stack the LEDs show power plus blue (no service).

- **LAN:** `br-lan` bridges `eth0.1 eth0.2 eth0.3 eth1` (sockets 1, 2, 4, 0), like stock `br0`; the switch table
  above is unchanged, so `x28-switch` still validates it. `lan` is static `192.168.70.1/24` on `br-lan`.
- **LAN IPv6 (#126):** `lan` has `ip6assign 64` and odhcpd (S35) sends RA and DHCPv6 on `br-lan` from the /64 the
  cellular WAN hands to netifd (`x28_mipc`, #125); the WAN keeps only a /128 so its on-link /64 does not shadow the LAN.
  Verified on the unit: a LAN client got SLAAC addresses and reached the IPv6 internet.
- **DHCP/DNS:** the vendor kernel has `CONFIG_NAMESPACES` off, so procd's `ujail` fails and every jailed service
  (dnsmasq, sysntpd) exits at start. With `procd-ujail` removed procd runs them unjailed and dnsmasq serves DHCP
  and DNS on the LAN. Images for this kernel must not ship `procd-ujail`.
- **LEDs:** the front LEDs sit behind the Tozed `tz_gpio_leds` driver, not `/sys/class/leds`. `package/x28-leds`
  writes `{u32 status, u32 type, u32 interval_ms}` records to `/dev/tz_gpio_leds` (format from the stock
  kernel's `tz_gpio_leds_write`; types from the device tree and stock `gpiod`): power `0x62`, Wi-Fi `0x06`,
  4G `0x0b`, 5G `0x0c`, signal red `0x20`, green `0x30`, blue `0x40`. `x28-leds selftest` checks the encoding
  and the state mapping. Signal colour (#162), from 5G SS-RSRP or else LTE RSRP: blue >= -70 dBm, green >= -90,
  yellow >= -105, red below; blinking blue while searching.
- **Wi-Fi (#127):** MT7915 DBDC on `mt_wifi` (no nl80211): `ra0` 2.4 GHz, `rai0` 5 GHz, which the driver registers as a
  virtual interface of `ra0` (opens only while `ra0` is up). `package/x28-wifi` is a netifd wireless handler (`mtwifi`):
  it renders `/etc/wireless/mediatek/mt7915.dbdc.b0/b1.dat` from `/etc/config/wireless` on a saved stock copy and
  hands the interface to netifd, which bridges it into `lan`. The image copies `l1profile.dat` and both profiles from
  the stock rootfs; calibration stays in `/mnt/vendor/nvcfg/e2p`. First boot's `wifi config` creates one open AP per
  band (like root's empty password; set both in LuCI on first login).
  Stock LuCI 23.05 builds Wireless Security choices only for `mac80211`/`broadcom` radios, so the builder inserts an
  `mtwifi` branch (WPA2-PSK, WPA3-SAE, mixed modes) into `wireless.js`; it refuses a LuCI build without the anchor.
  LuCI also hides radio and network options for non-mac80211 radios, so the builder adds `mtwifi` blocks for the ones the
  handler maps (#166): `txpower_pct` (`TxPower`, a percentage: the driver has no dBm setting), `beacon_int`, `hidden`,
  `isolate`, `wmm`, `dtim_period`, `macfilter`/`maclist` (`AccessPolicy0`/`AccessControlList0`; the driver renumbers the
  5 GHz BSS to slot 1 in `DBDC_card0.dat`) and `ieee80211w` (`PMFMFPC`/`PMFMFPR`). netifd reads a handler's option list
  only at start, so a new option needs a netifd restart on a running unit. Two more radio options exist in UCI only (no LuCI field): `whnat` (`WHNAT`; `0` switches the offload engine off and frees about 65 MiB per radio, #597) and `performance` (`1` runs the vendor's Performance Mode tweaks after the radio is up: `iwpriv` `EDCCAEnable=1`, `SCSEnable=0`, `TxBurst=0` and two MAC registers, #583; undo by unsetting it and restarting Wi-Fi). A band whose networks are all disabled can't be
  switched off on its own (`RadioOn=0` turned the whole card's flag off and `ra0` beaconed an open `HT_AP0`): `rai0` goes
  down; `ra0` goes down too unless it has to carry `rai0`, and then it gets a hidden WPA2 network with a random key.
  The frequency widget offers "auto", AC and AX only when hostapd reports `acs`/`11ac`/`11ax`; the builder lets an
  `mtwifi` radio count as having them. Client mode is available with the client-capable handler (#631); Ad-Hoc stays hidden.
  All LuCI edits are anchored string replacements in `first_boot.py` (`luci_edits()`), applied once each.
  LuCI bakes `?v=<revision>` into its header templates and uhttpd serves files dated 1970, so `first_boot.py` appends a hash
  of `www/` to those strings: a browser fetches LuCI's JS and CSS again after an image that changed them (#187).
- **Several networks per band (#640):** `mt_wifi` creates `ra1`..`ra3` / `rai1`..`rai3` only when the module loads, from `BssidNum` in the profile
  (a card reopen reads the new value but adds no netdev; measured). `x28-wifi-l1` (S05) therefore sets `BssidNum=4` in both bands' profiles and their `.stock`
  copies before the module loads, and the handler maps the 1st..4th AP `wifi-iface` of a radio to `ra0`..`ra3` (`rai0`..`rai3`), with `;` lists in the profile
  (`AuthMode`, `EncrypType`, `HideSSID`, `NoForwarding`, `WmmCapable`, `PMFMFPC/R`) and `SSID<n>`, `WPAPSK<n>`, `AccessPolicy<n-1>`; unused slots stay down. A fifth network fails
  with `TOO_MANY_APS`, and an image whose profile still has `BssidNum=1` fails the second network with `MULTI_SSID_UNAVAILABLE` instead of ignoring it. Beacon interval,
  DTIM and channel are per radio (the first network's DTIM). A WPA2 client (the Linksys) joined a second 5 GHz network and got a LAN lease. Not verified:
  per-network MAC filters on the 2nd to 4th network and on the 5 GHz band, a fresh image.
- **Wireless modes (#640):** Access Point (up to 4 per band) and Client (one per band). LuCI offers only these two for `mtwifi`, and the handler refuses
  anything else with `UNSUPPORTED_MODE`, including `option wds 1`. Why the others are out:
  - **WDS:** this `mt_wifi` build has only MediaTek's peer-to-peer WDS (`WdsEnable`, `WdsList`, links `wds0..`/`wdsi0..`), not the 4-address AP and client
    that OpenWrt's "Access Point (WDS)" and "Client (WDS)" mean (no MWDS or A4 keys in the module). Measured: with lazy WDS (`WdsEnable=4`) the card
    created `wdsi0..7`, and a Linksys MX5300 client in `wds 1` mode associated with WPA2 but passed no traffic (no lease, no ping); the same client without
    `wds` got a lease at once. mac80211 dropped the peer-to-peer WDS mode, so no standard OpenWrt device can pair with it.
  - **Monitor:** no monitor or sniffer interface or key is exposed (the module has the firmware command, not the ioctl); "Air Monitor" only tracks
    the RSSI of listed MACs.
  - **802.11s mesh and Ad-Hoc:** not tried. The module's `mesh`/`meshi` interfaces (l1profile) and `MAP_*` code are MediaTek EasyMesh, not 802.11s,
    and EasyMesh needs the vendor's controller daemons, which the image does not ship.
- **Wi-Fi client mode (#631–#634):** use **Network > Wireless > Scan > Join Network**, or edit an interface and
  choose **Client**. The regular LuCI dialog creates a DHCP network (normally `wwan`) and assigns its firewall zone;
  network addressing, routing metrics and firewall policy remain standard OpenWrt settings. The image builder records
  the scanned AP's channel because this driver does not choose it automatically. For a manually configured client,
  set the radio to the upstream AP's channel. One AP and one client may coexist on each band, sharing its channel.
  `mode 'sta'`, `ssid`, `encryption`, `key`, optional `bssid`, `ieee80211w` and `network` are read by netifd;
  clients map to `apcli0` (2.4 GHz) and `apclii0` (5 GHz). Open, WPA2-PSK, WPA3-SAE and the existing mixed modes
  are supported; encrypted networks use 8–63 character passphrases. SAE requires PMF. Unsupported modes and duplicate
  AP/client sections fail explicitly before hardware is changed. Disable a section or remove it to undo client mode.
  A 2.4 GHz client uses HT20 to avoid the driver's HT40 secondary-channel handshake failure (#633); an AP on that band
  also uses 20 MHz. The two radio handlers serialize changes to the shared card and reapply the other band's active
  client after reopening it. Active credentials are cached only in root-readable `/var/run/mtwifi`, removed on teardown.
  Routed clients use the normal network/firewall path. For a client bridged into LAN, `x28-wifi-client` registers a fw3
  include and refreshes ebtables rules on interface changes and firewall reloads: the driver's broadcast MAC translation
  for unknown routed IPv4 destinations is redirected to the router (#634), with local subnets, multicast and broadcast
  excluded. The image ships `ebtables-legacy`; no manual `opkg` installation is needed. Bridge only one uplink into an
  upstream LAN: bridging both Ethernet and Wi-Fi to the same upstream segment can create a loop.
  **Hardware evidence:** both bands have routed DHCP clients (WPA2 on 2.4 GHz, WPA3-SAE on 5 GHz), and both
  reconnect after a full Wi-Fi down/up cycle and an owner-approved reboot. CLI and LuCI's iwinfo RPC report their encryption correctly after the
  updated handler regenerates profiles; restart `rpcd` after manually replacing libiwinfo so it unloads the old library.
  See [TESTING §57](TESTING.md#57-native-wi-fi-clients-on-both-bands-631635-2026-11-20).
  **Not verified:** a fresh packaged image, open clients, browser rendering after the library update
  and the automatic bridge-helper startup/reload path on a fresh image. The helper was exercised on an isolated DHCP bridge: forwarding counters changed from 0/3 to 3/3 with its rules enabled. IPv6 forwarding through a bridged client remains unverified; the MAT workaround
  covers IPv4 only. Automatic following of an upstream channel change, enterprise
  authentication, mesh and Ad-Hoc are not implemented. This is netifd/UCI/LuCI integration on the vendor driver,
  which still has no nl80211 support.
- **WPS push button (#262):** off unless a network has `wps_pushbutton '1'` (a checkbox on the Wireless Security tab, offered for
  WPA2-PSK and WPA2/WPA3 mixed mode; WPS cannot give out a WPA3-only key). `/sbin/x28-wps` (procd, `S97x28-wps`) reads the Tozed
  button driver `/dev/tz_gpio_keys` (`[event, key, ms]` words: event 1 is key-down and 2 key-up, key 2 is the WPS button and key 1 reset, `ms` is the hold time on key-up; event 3 repeats once a second while a key is held) and on a press
  drives `iwpriv` (`WscConfMode=7`, `WscMode=2`, `WscGetConf=1`) for two minutes on each enabled network, then `WscStop`. The stock
  profiles keep `WscConfMode=0`, so nothing offers WPS between presses. Not verified: pairing with a client (see #262).
- **Reset button (#551):** the same reader follows key 1: at the first hold tick at or past 10 s it blinks the front LEDs
  (`x28-leds blink`) and runs `firstboot -y -r`, the factory reset. Only a hold whose key-down it read counts, and only while the
  driver's hold time matches the time since then, so a button down at boot or stale queued records don't reset; holds begun in the
  first 180 s of uptime are ignored, so the reboot never lands before `x28-bootok` reset the tries. Seen on
  a unit (2026-11-13): the driver's ticks come about 1.1 s apart, so the reset fires about 11 s after the press; ticks ran past 21 s.
- **Wi-Fi info for LuCI (#165):** `mt_wifi` has no nl80211, so the feed's `libiwinfo` sees no radios. `tools/build/sdk_packages.sh`
  builds iwinfo 2023-07-01 with the SDK and `package/iwinfo-mtwifi/100-mtwifi-backend.patch` (release 2, preferred by
  ImageBuilder): wireless extensions for ESSID/BSSID/channel/mode/bit rate (the rate is read as unsigned: the driver keeps bits per second in a signed 32-bit field, and the X28 PRO's 4-stream 80 MHz rate of about 2.4 Gbit/s wraps negative, which showed as "?" in LuCI), per-band mode lists, channels from the country's region (no DFS flags), and associated stations from the driver's station table
  (`SIOCIWFIRSTPRIV + 0x1F`, 56-byte entries, the layout stock's `ioctl_helper.so` reads). Tx power, radio signal/noise and
  station data rates stay unknown. On a unit: `iwinfo rai0 info` shows `Type: mtwifi`; `iwinfo rai0 assoclist` lists clients.
- **Wi-Fi country (#177):** `/usr/share/x28-wifi/regions` maps a country to the driver's `CountryRegion` and `CountryRegionABand`, picked
  from the SDK driver's `rt_channel.c` as the largest region that stays inside the country's channels; `channels5` lists each 5 GHz
  region's channels. The merged profile takes the country from the 5 GHz profile, so LuCI sets it on both radios. The driver doesn't
  enforce the region (observed: Iran stayed on 36), so the handler replaces `auto` or a channel the country doesn't allow with the
  region's first channel. `auto` is therefore not an automatic choice.
- **Wi-Fi scan (#176):** the backend's `scanlist` starts a `PartialScan` at most every 60 s per band and reads the table with
  `RTPRIV_IOCTL_GSITESURVEY`. A full `SiteSurvey` moved a phone from 5 GHz to 2.4 GHz every time (2 of 2, 3 pings lost); a partial one, a channel
  at a time, didn't (3 of 3, 0 of 74 lost), but takes about 16 s on 5 GHz and 9 s on 2.4 GHz. The table ioctl would wait that long in the kernel, so
  a call returns nothing until the survey time has passed and LuCI's next polls fill in. Channel Analysis stops polling after its first answer, so `first_boot.py` makes it wait for one with results. The driver reports signal in percent, so it converts back
  to dBm (-50 dBm or better shows as -50), and widths above 40 MHz aren't in this table. `sh tests/test_mtwifi_scan.sh` checks the line parser.
- **Install space (#183):** Disk space would be only `rootfs_data` (22.8 MB). `lib/preinit/79_x28_user_data` attaches `user_data`
  (ubi1, stock's volumes `customer` and `data`) before `mount_root`, and `etc/config/fstab` makes `data` (278 MB free) the overlay
  through stock OpenWrt's `block extroot`. Nothing is formatted, so stock slot B keeps its files. If the volume is missing or
  doesn't mount, `rootfs_data` serves as before; so it does from slot A's third boot try on, so a bad overlay can't run the
  tries up to stock B's repair (a persistent fault cycles bad, bad, good). `block` binds the overlay to the image's root UUID, so
  the hook starts the overlay fresh on a new image, as flashing does to `rootfs_data`. The image ships only `ubiattach` and
  `ubinfo` of `ubi-utils`; `ab_guard` allows `ubiattach` in that one file only. `/sbin/firstboot` is ours
  (#551): `jffs2reset` doesn't reach this overlay, so it marks the volume and the hook removes the overlay at the next boot; LuCI's
  "Perform reset" and the reset button call it. Limits, see `docs/RECOVERY.md`: reflashing identical bytes keeps the overlay, and a fall-back boot has `rootfs_data`'s own
  settings (LuCI password empty, new Wi-Fi key and host key). Keep free space on it: stock B's `/data` is the same volume.
- **Modem at boot (#131):** `package/x28-modem` (`S19x28-modem`, before network) creates the `/dev/mtd/<name>` and
  `/dev/block/<name>` links from `/proc/mtd` plus active-slot aliases, mounts the vendor yaffs2 partitions, starts the
  vendor daemons through their own stock init scripts (`nvram_daemon` once, `ccci_fsd`, `ccci_mdinit`, `ql_ril_service`,
  `ql_netd`, `mipc_submonitor`, `atci_service`, `atcid`), creates the one-ACM USB gadget, sends `AT+CFUN=1` and `ifup wan`,
  in the background. The builder copies those init scripts, their binaries (with ELF dependencies) and `vendor/etc`
  from the stock rootfs. Verified live without a reboot: with everything above ccci stopped and the gadget removed, the
  script brought `wan` back in 25 s. A real reboot test waits for slot A to be marked successful (A retry 4, success 0).
- **Overlay:** `/usr` on this unit is unwritable until reboot (an earlier upper-dir removal), so `x28-leds`
  installs to `/sbin`.

## Boot-path guard against flash and other-slot writes (#87)

`tools/build/ab_guard.py` runs inside `first_boot.py` and `package_ubi.py` (and standalone on any
`rootfs-management.tar.gz`). It starts from everything that runs at boot (`inittab`, `rcS`, enabled
`rc.d` links, `rc.local`, preinit, hotplug, cron, uci-defaults), follows every `/etc|/lib|/usr|/sbin|/bin`
path those scripts mention (a deliberate over-approximation: a mentioned directory pulls in all its
scripts), and refuses the build on `ab_image_sync`, `zmtk_boot_done`, `bootctrl`, `platform_do_upgrade`,
`mtd ... write`, `nandwrite`, `flash_erase`, `ubiupdatevol`, `ubiformat`, `sysupgrade` as a command or
`of=/dev/{mtd,ubi,block}`. Any `lib/upgrade/*` or `zmtk_boot_done` path is refused even if unreferenced.
Plain reads (`/dev/mtdblock`, `/sysupgrade.tgz` tests) are allowed.

**Observed (2026-10-29):** six synthetic tests pass (every writer form in an enabled script, in a sourced
library, and in each root type; unreferenced scripts and plain reads pass). The private #86 profile
passes (705 boot-reachable files scanned, no hits), so the stock clone in `zmtk_boot_done`
(`ab_image_sync "_b"` at line 42, retry repair at lines 124-141) has no path into the image.

**Not covered:** this is text only. It does not prove that a vendor ELF, busybox applet or `mount_root`
never writes flash, nor guard against a user later adding such a script to the persistent overlay.
Stock's success handling is gone with the script: slot A's retry/success records are never cleared by
the image, so what LK does on later boots (and any fallback to B) is part of #92 and is unverified.

## Physical console shell (#104)

`first_boot.py` adds `ttyS0::askfirst:/bin/ash --login` to `/etc/inittab` (kernel console `ttyS0,921600n1`) and
refuses a stage without `/bin/ash`. This replaces the earlier no-console profile: failsafe is still removed, SSH is
still key-only and root's password is still locked, but the UART now gives a root shell after Enter, with no
password. It is reachable only through the board's UART pads (1.8 V, shifted; see [RECOVERY](RECOVERY.md)). The
boot-path guard still passes (705 files), and the manifest limits list the console. The first A boot is therefore no
longer kernel-log only; the write plan should say so once #103 lands.

**Observed offline (2026-10-29):** 10 synthetic tests pass; `private/build/native-ubi-104/` (SquashFS digest
`b0696c5b...`, padded image `23127d94...`) passed the independent UBI check; the packaged `inittab` shows the single
console entry, `bin/ash -> busybox` and `dev/console`. **Not verified:** that the prompt appears on hardware, and
that procd creates `/dev/ttyS0` without devtmpfs (stock does the same for its getty).

## Root password and overlay persistence (#143)

Like stock OpenWrt, root starts with an **empty password**: LuCI accepts it and asks you to set one (Network is LAN only; the
`wan` firewall zone rejects input). Dropbear is started with `-B` (`tools/build/files/etc/uci-defaults/90-x28-dropbear-blank` patches its init script at first boot), so SSH also accepts the empty root password (#361) until you set one; no key is baked in. The image also enables `S95done` (`mount_root done`); without it `mount_root`
reports 'overlay filesystem has not been fully initialized yet' and discards the overlay at every boot, losing passwords, host
keys and settings. Set the password in LuCI (System > Administration) or with `passwd` over SSH.
The image also writes stock OpenWrt's NTP section (`*.openwrt.pool.ntp.org`) and enables `S98sysntpd` (#169): the unit
boots with its clock at 2010-01-01, and HTTPS (`opkg`, LuCI Software) fails until the clock is set.

## Boot tries reset and SSH on port 22 (#145)

The preloader adds one "tries" to the A record in all four `misc` copies on every boot (observed 0 -> 1 after a reboot). Stock
resets it to 0 after each good boot; the native image did not, so a healthy slot A would run out of its inferred 7 tries and
stock B would repair (erase) it. `x28-bootok` (START=96) does what stock does: once Dropbear and the LAN are up, on the running slot (A or B),
it writes 0 to that slot's tries byte (A 2057, B 2061) of each copy that is not 0 (copy at 0x800 last, after checking all four are boot-control
records and reading each byte back), with the stock `dd-nand` + `libnandapi.so` copied into the image. It never writes the
success byte, priorities or any other partition; a boot that never reaches it keeps counting, so the fall-back to B stays.
`ab_guard` allows the `dd-nand` token in that one script only while it keeps the reviewed shape. Dropbear now listens on
port 22 (LAN only, key-only), like standard OpenWrt; update `~/.ssh/config` and the known_hosts entry when you flash it.
If one write fails, earlier copies stay at 0 and later ones keep their tries (a mixed record, which the preloader's handling of is unverified); the next boot retries.

**DHCP at boot (`x28-dhcp`, START=96).** `dnsmasq` starts at S19, before the network (S20), and its init script adds the DHCP range only if netifd can
already report the LAN address; otherwise it skips the range without a message, so `dnsmasq` answers DNS but not DHCP and nothing retries (seen on
the X28 PRO unit: the boot log has no `DHCP, IP range` line for the first two `dnsmasq` starts, and only a restart of the bridge fixed it).
`x28-dhcp` runs `/usr/libexec/x28-dhcp-guard` for the first 20 minutes after boot: once `br-lan` has its address, if the running `dnsmasq` config has no
`dhcp-range`, it restarts `dnsmasq` (at most 3 times) and logs `x28-dhcp: dnsmasq has no DHCP range for lan; restarting it`. It does nothing when DHCP is
fine or `dhcp.lan.ignore` is 1. `sh package/x28-dhcp/files/x28-dhcp-guard selftest` checks the range test.

## opkg feed for the vendor kernel (#200)

Userspace packages install from the official feeds, but their kmods need kernel 5.15 and no `kernel` package is installed, so anything depending on a kmod fails. `tools/build/kmod_stub_feed.py` builds a feed with a `kernel` package for the running kernel and an empty package for each feed kmod the kernel already has. It installs no files.

The official core feed stays enabled because it also carries packages such as `iptables-mod-*`. The stubs' version has an epoch (`1:4.19.205-x28`), so they outrank the 5.15 packages. A kmod with no stub still depends on the 5.15 `kernel`, so `opkg` refuses it instead of installing a module that can't load.

- **List:** `package/x28-kmod-stubs/stubs.txt`, 180 of the core feed's 976 kmods (feed-3 adds 25 packages with modules built for this kernel, see [PACKAGE-FEED](PACKAGE-FEED.md)). A kmod is listed only if all its modules, and those of its kmod dependencies, are on the unit or built in.
- **Renames:** 4.19's `nf_log_common`, `nf_log_ipv4` and `nf_log_ipv6` count as 5.15's `nf_log_syslog`, and `ipt_MASQUERADE` and `ip6t_MASQUERADE` as `xt_MASQUERADE`.
- **Incomplete packages are refused:** no stub for `kmod-ipt-ipset` (missing `ip_set_hash_ipmac`), `kmod-ipt-extra` (missing `xt_cgroup`) or `kmod-inet-diag` (missing `raw_diag`). Dependents are also excluded. `ipset` itself installs through the explicit vendor subset below; do not use `--nodeps` to hide a gap.
- **Check:** `map` takes built-in modules from `modules.builtin` in the SDK tree. `verify` then confirms each one against the unit's own `/proc/config.gz` and `/sys/module`.

```sh
# Regenerate or check the list. Downloads the core feed's kmods (about 29 MB) and reads their file lists.
python3 tools/build/kmod_stub_feed.py map --modules MODULES.txt --builtin modules.builtin [--check]
# Confirm the list against the unit's kernel. The three files are read-only captures from the unit.
python3 tools/build/kmod_stub_feed.py verify --modules MODULES.txt --config CONFIG --sysmodule SYSMODULE.txt --kernel-tree KERNEL_TREE
# Build the whole feed (stubs and ipset; see the vendor-ipset doc for its inputs), then test with the image's real opkg (arm64 host)
python3 tools/build/vendor_ipset.py --upstream IPSET.ipk --library LIBIPSET.ipk --modules MODULES.txt --out FEED_DIR
docker run --rm --cap-add MKNOD -v ROOTFS_DIR:/in:ro -v FEED_DIR:/feed:ro -v "$PWD/tools/build:/t:ro" \
  debian:stable-slim bash /t/opkg_feed_test.sh
```

Tested on a unit: [test 36](TESTING.md#36-x28-opkg-feed-on-the-unit-2026-11-02).

**Beta feed audit (2026-11-01, #200; historical, written before the feed was published and since superseded by `feed-1`, `feed-2` and `feed-3`):** read-only live checks found no installed `kernel` package and the official 5.15 core feed still configured. The clock was correct, signature checking enabled and overlay had about 240 MiB free. No feed/key/package was changed on the device. The proposed feed remains unhosted and uninstalled; built-in coverage derived from the sibling SDK still needs corroboration before deployment.

### Explicit vendor-ipset subset (#200)

The [vendor-ipset packaging follow-up](research/vendor-ipset-packaging.md) supplies local metadata-only
variants of both `ipset` and `libipset13`, depending on an explicitly named vendor subset rather than the
incomplete official aggregate. Their upstream payloads/scripts are preserved, and `hash:ip,mac` remains
unavailable. This is a locally tested candidate, not a hosted feed or installed image feature.

### Signed-feed release preparation (#200)

The [signed-feed preparation](research/signed-package-feed.md) freezes the reviewed feed (209 packages in `feed-3`)
(stubs and vendor ipset), signs and verifies it locally, and stages an allowlisted release bundle. Its public
key is checked in; its private key stays outside Git. It is hosted as release assets (`feed-1`, `feed-2`, and `feed-3` on the explicit URL `https://github.com/mralinp/zlt-x28-openwrt/releases/download/feed-3`, see [PACKAGE-FEED](PACKAGE-FEED.md)), and `first_boot.py` puts its URL and key in the image, replaces the stock kernel records with a `kernel` record, and clears the old `kmod-*` files (#202). Check a built rootfs with `tools/build/image_feed_test.sh`.

## VPN set and WireGuard in the image (#230)

The userspace adds `openvpn-openssl`, `luci-app-openvpn`, `xl2tpd`, `ppp-mod-pptp`, `wireguard-tools` and
`luci-proto-wireguard`. `dnsmasq` becomes `dnsmasq-full`, built by `sdk_packages.sh` with ipset on and nftset off (#203),
because the feed's build needs nftables. Its `kmod-ipt-ipset` dependency is dropped; the `ipset` utility comes from the
X28 feed. `userspace.sh` fails if the image did not take this build.

- **OpenVPN:** `S90openvpn` is enabled; it starts only the tunnels enabled in `/etc/config/openvpn`. The OpenSSL build was
  chosen over mbed TLS for its download speed ([TESTING 37](TESTING.md)).
- **L2TP and PPTP:** clients only, configured as LuCI interfaces. PPTP needs the `kmod-mppe` stub in the feed (`feed-2` and later).
- **WireGuard:** the vendor kernel has no WireGuard. Our module and the TPROXY set are built from the sources in
  [`package/x28-kmods`](../package/x28-kmods/README.md) against the private SDK tree, so the built modules never enter
  this repository, CI or a feed. Build them into `private/kmods` as that README shows; `first_boot.py --kmods
  private/kmods` requires all eight, so no image goes out without them (#248).

  It adds the module, a `kmod-wireguard` record at the kernel's version (so `wireguard-tools` resolves), and
  `x28-kmods` (`package/x28-kmods`). Our modules go in `/lib/modules/x28`, out of reach of the kernel's on-demand `modprobe`.
  That script loads them 30 s after boot, after `x28-bootok` has reset the
  boot tries, then brings up any WireGuard interfaces. A marker in `/etc` stops a load that crashed the unit from being
  retried, so a crash cannot become a boot loop.
  The module loads with no symbol version check; see [#227](https://github.com/mralinp/zlt-x28-openwrt/issues/227).
  Setting up a server and peers: [WIREGUARD.md](WIREGUARD.md).
- **Publishing the modules (#352):** they cannot be built from public files: `build.sh` needs the configured SDK kernel
  tree (vendor patches, config, headers), and a vanilla 4.19.205 tree is not a substitute ([CRC research](research/kernel-module-crc.md)).
  The built `.ko` files are another matter: the owner accepted publishing built artifacts made with the SDK tree
  (the native image, #254), the sources are GPL-2.0 and public, and the SDK's own files stay out. So the eight
  modules are built locally and published only as packages: the module `.ipk` files sit on the newest feed release
  ([PACKAGE-FEED](PACKAGE-FEED.md)), one set of files for the signed feed and the image (#419). Their hashes are pinned in
  `package/x28-kmods/ipk.sha256`; after a feed update run `python3 tools/build/release_check.py pin --feed FEED_DIR`
  and commit it. The old `kmods-4.19.205` release is no longer used.
  Every `vX.Y.Z` release carries one assembly asset, `x28-assembly-vX.Y.Z.tar.gz`, plus `SHA256SUMS`. It holds
  everything the flasher needs to assemble the image except the vendor files from the unit's own backup: the OpenWrt
  userspace rootfs and its manifest, `overlay/` (the package files `first_boot.py` reads), `kmods/` (the eight modules,
  the `.ko` files unpacked from the pinned module ipks by `release_check.py kmods`), `ipk/` (the x28-* packages built by `release_check.py x28` and the pinned module ipks; ipset from `feed-2`; `alsa-lib` and `libstdcpp6` from OpenWrt
  23.05.5, pinned by hash in `release.yml`) and its own `SHA256SUMS`. The flasher downloads the latest release, unpacks
  that one file and runs the assembly with `--kmods kmods --ipk ipk/*.ipk`.
- **HTTPS for LuCI:** `libustream-mbedtls` and `px5g-mbedtls`; `first_boot.py` sets `redirect_https` and the certificate
  name `x28`. uhttpd makes a self-signed EC certificate on its first start, so each unit has its own, and browsers warn
  about it once.
- **Passwall2 (#198):** `luci-app-passwall2`, `xray-core` and the `iptables-mod-tproxy`, `-socket`, `-iprange`,
  `-conntrack-extra` and `-extra` extensions, from the Passwall build feeds (key `0abda65a492b4887`, in
  `package/x28-feed/files/passwall.pub`). `--kmods` adds the 7 TPROXY and socket modules with `kmod-ipt-tproxy` and
  `kmod-ipt-socket` records. Passwall2's rules need `ipset`, which comes from the X28 feed (the vendor kernel has only part
  of `kmod-ipt-ipset`, #200): fetch it once with
  `gh release download feed-2 -D private/feed-2 -p 'ipset_*' -p 'libipset13_*' -p 'x28-ipset-kernel_*'` and pass the three
  files to `--ipk`, which installs them with their opkg records. `libmnl0` comes from ImageBuilder.
- **Kernel records:** for every `kmod-*` an installed package depends on and the vendor kernel provides
  (`package/x28-kmod-stubs/stubs.txt`: `tun`, `ppp`, `pptp`, `mppe`, `pppol2tp`, the iptables and conntrack set),
  `first_boot.py` writes an empty record, so opkg sees those dependencies met. One stays unmet by design:
  `iptables-mod-extra` wants `kmod-ipt-extra`, and the kernel has its `owner`, `addrtype`, `pkttype` and `quota` matches
  but not `cgroup`. `first_boot.py` does what Passwall2's `uci-defaults`
  would (the profile strips them): its config with `prefer_nft=0` and `tcp_proxy_way=tproxy`, the firewall include,
  `dhcp localuse`, its `ucitrack` entry and the feeds. Passwall2 keeps its boot and stop links (`S99`, `K15`; `enabled` needs both), because LuCI's apply skips services that are not enabled (#297); `x28-kmods`
  starts it again once `xt_TPROXY` is in, in case its own delayed start came first. `S80ucitrack` is kept too: without it
  LuCI's Save & Apply never restarts non-procd services such as Passwall2, so its switch saves but does nothing. See
  [PASSWALL2](PASSWALL2.md).
- **LuCI themes (#614):** the profile strips `etc/uci-defaults/30_luci-theme-bootstrap`, the script that registers the installed themes. Without its entries `/etc/config/luci`
  has an empty `config internal themes` section and LuCI's System page refuses every save (`Option "Design" contains an invalid input value`), so `first_boot.py`
  writes the Bootstrap, BootstrapDark and BootstrapLight entries itself (x28-flasher#125, in v1.2.1 and later). The other stripped scripts were not reviewed (list in x28-flasher#124).
- **LAN kill switch (#251):** the clean rootfs contains `/etc/x28-killswitch.sh`, its fw3 include, and Passwall2
  service hooks. Enabling Passwall2 blocks direct non-ICMP cellular forwarding for IPv4/IPv6 LAN
  clients; disabling it clears the guard. ICMP (including ping) stays direct, not tunnelled. Router-originated
  traffic is not guarded. No restored settings are required; Passwall2 is still off until configured. See
  [behavior and limits](PASSWALL2.md#lan-kill-switch) and [test evidence](TESTING.md#40-passwall2-lan-kill-switch-with-direct-icmp-2026-11-02).

The feed is now [`feed-3`](PACKAGE-FEED.md) (the CI build still takes the ipset packages from `feed-2`; they are the same files). Without Passwall2 the rootfs is 11.4 of 30 MiB (image 219
was 7.6); with Passwall2, xray, the modules and `ipset` it is 23.75 MiB (#248). Check a built image with `image_feed_test.sh` (it also fails when the LuCI theme entries are missing, #614).

## Getting an image from the x28-flasher wizard (#285)

The wizard's **Build** entry puts a flashable image folder (`manifest.json` and `rootfs-a-experimental.bin`) under
`private/build/native-ubi-*`, which is where **Flash** looks. Two sources:

- **Download:** the newest release that carries the asset `x28-native-image.tar.gz` (exactly those two files) and the
  release's `SHA256SUMS` naming it. The wizard checks the archive against `SHA256SUMS` and the image against the manifest, and
  unpacks the two files by name. The **Image** workflow attaches them to each release once the `X28_INPUTS_TOKEN` secret is set (#254).
  The checksum only proves the download is intact: Flash still asks the owner to type the image hash.
- **Local build** (source checkout and Docker only, #311): fetches what is public into `private/build/inputs`, each file checked
  against a SHA-256 (the newest release's userspace tarball and the `feed-2` ipset packages by GitHub's asset digest; `alsa-lib`
  and `libstdcpp6` from downloads.openwrt.org by pinned hash), and extracts the stock rootfs from the backup's `rootfs_b` image
  in the tools container (no network, read-only input). It asks only for your SSH public key and the kernel-module folder
  (built against the private SDK, so not fetchable), then runs `stage_native.py`, `first_boot.py` and `package_ubi.py` in the
  container as above, into `private/build/local-<time>` and `native-ubi-local-<time>`.
