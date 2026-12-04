---
name: ensp-lab
description: >-
  End-to-end automated workflow for Huawei eNSP network labs on Windows: design or
  inspect .topo topologies, preflight the local eNSP environment, boot devices until
  VRP consoles answer, push per-device VRP configurations with line-level error
  recovery, wait for protocol convergence, run automated self-verification, back up
  running configs, and export Word (.docx) delivery reports. Use whenever the user
  asks to build, configure, run, verify, or report on a Huawei eNSP topology or
  network lab (VLAN, STP, OSPF, BGP, IS-IS, MPLS, VRRP, DHCP, NAT, ACL, IPsec, WLAN,
  or custom homework topologies).
---

# Huawei eNSP Full-Auto Lab Workflow

Drive Huawei eNSP labs from topology design to verified delivery using the `dsh-ensp` MCP tools (or the `ensp` CLI when MCP tools are not loaded).

## Workflow Overview

Choose **Path A** (built-in scenario), **Path B** (existing `.topo` file), or **Path C** (custom requirements), then execute the verification and delivery phases.

### Phase 1: Plan & Prepare Topology

- **Built-in scenario (50 presets):**
  1. Call `ensp_scenarios` (with `search`, `level`, or `syllabus`) to find the best matching scenario ID.
  2. Call `ensp_scenario` (`id`) to read the step-by-step plan, addressing blueprint, pitfalls, and official curriculum mapping.
  3. Call `ensp_build_topology` (`path`, `scenario`) to write the `.topo` file.
  4. Optional: call `ensp_preset_config` (`scenario`) to retrieve the baseline interface/IP addressing script; layer routing/policy commands on top.
- **Existing `.topo` file:**
  1. Call `ensp_inspect_topology` (`topology`) to decode every device model, console TCP port, VRP interface name on each link, image compatibility, and a Mermaid diagram. Never guess flat port indices from raw XML.
- **Custom topology:**
  1. Check valid models and VRP interface ranges via the `ensp://models` resource (or `ensp_inspect_topology` after building):
     - `AR2220`: `GigabitEthernet0/0/0`..`0/0/2` (starts at 0)
     - `S5700` / `S3700`: `GigabitEthernet0/0/1`..`0/0/24` (starts at 1)
     - `PC`: `Ethernet0/0/1`
     - `Router`: `GigabitEthernet0/0/0..1`, `Serial0/0/0..1` (auto-wired with Serial media)
  2. Call `ensp_build_topology` with explicit `devices` and `links`.
- **Image check gate:** If `unsupportedDevices` is non-empty, stop before launching eNSP and either install the missing image via `ensp_images` or swap the device model.

### Phase 2: Environment Preflight

Call `ensp_doctor` (`topology`, `deep: true`) before the first launch in a session (or after any failure):
- If `ok` is `false`, present every failing check together with its `fix` and stop until resolved (common fixes: run elevated as Administrator for `input-injection`, install VirtualBox/eNSP, or free occupied console ports 2000-2100).

### Phase 3: Launch & Boot Devices

- Call `ensp_open` (`topology`) to launch or reuse eNSP.
- Call `ensp_start` (`topology`) to calibrate toolbar anchors, click Start, and poll every console port until VRP answers with a prompt.
- Note: `ensp_start` minimises eNSP automatically after clicking unless `keepWindow: true`. Call `ensp_show` anytime the user wants to inspect the GUI.

### Phase 4: Push Configuration

- Push per-device VRP scripts with `ensp_apply` (`device`, `port`, `script`, `save`), or push a folder of `<device>.cfg` files concurrently with `ensp_apply_dir` (`directory`, `topology`, `save`).
- You can also run Phases 1-6 together in one coordinated call using `ensp_run_lab` (pass `skipStart: true` when resuming on an already-booted lab).
- **VRP scripting tips:**
  - `system-view` at the top is optional (handled idempotently); `sysname <NAME>` updates prompt tracking automatically.
  - Blank lines and `!` / `#` comments are skipped.
  - Re-running after a 1-line fix is safe: VRP "already exists" lines are skipped as no-ops.
  - On failure (`ok: false`), inspect `failedAt.line`, `failedAt.command`, `failedAt.error`, and `failedAt.output`, fix the command or view transition (`quit`), and re-apply.

### Phase 5: Wait for Convergence & Self-Verify

Never declare a lab complete solely because `ensp_apply` succeeded.
- Use `ensp_wait` for protocol convergence (`preset`: `ospf-full`, `ospf-route`, `bgp-established`, `isis-up`, `vrrp-master`, `ping`, or a custom `command` + `contains`/`matches`).
- Run `ensp_verify`:
  - Built-in scenarios: pass `scenario` + `topology`.
  - Custom topologies: pass `topology` + `checks` array (`[{ id, device, command, contains?, notContains?, matches?, minLines? }]`).
- **Honest verdict rule:**
  - `ok: true` and `verified: true` -> lab passed assertions.
  - `ok: false` -> diagnose with `ensp_query`, fix config, and re-verify.
  - `verified: false` (`ok: null`) -> explicitly state the result is **unverified** (smoke commands ran without assertions) and add custom `checks` to prove the intended state.

### Phase 6: Deliver & Clean Up

- Export live configs from devices with `ensp_backup` (`topology`, `outDir`) so the user has reproducible `.cfg` files.
- Generate a 6-chapter Word delivery report with `ensp_report` (`scenario`, `topology`, `out`) when requested.
- Only call `ensp_stop` when the user asks to shut down the lab.

## Huawei eNSP Pro Workflow (REST + STOMP WebSocket)

When automating an **eNSP Pro** server, use the `ensp_pro_*` MCP tools (or `ensp pro <subcommand>` CLI):

0. **Proactive Clarification Gate (Ask Before Guessing):**
   - Every user's eNSP Pro VM/server address differs. If `ENSP_PRO_URL` is not configured and the user has not stated their eNSP Pro URL, **ask the user for their server URL (e.g. `https://<ip>:8443`) first** — never guess an IP.
   - Also ask proactively for any other user-specific input that cannot be auto-checked: credentials (only if `ensp_pro_doctor` reports `pro-auth` failed on a non-standalone server), which sandbox to reuse vs replace when multiple exist, missing third-party image paths, or custom lab addressing/report paths.
1. **Preflight (`ensp_pro_doctor` / `ensp_pro_status`):** Verifies HTTPS reachability, standalone passwordless (or credential) auth, STOMP `/web.socket` console broker, and the live device catalog with syntax families (`ENSP-LSW` campus L2/L3 vs `ENSP-CE` CloudEngine DC switch, `ENSP-USG` YunShan OS firewall, `PC-CLIENT` Linux bash, and third-party `CUSTOM-IPS` / `CUSTOM-DDOS`).
2. **Preview & Deploy (`ensp_pro_deploy`):** Pass `dryRun: true` first on custom labs to validate models, interfaces, link conflicts, and addressing without creating a sandbox; then deploy (pass `sandboxId` + `replaceExisting: true` to replace topology in-place while preserving `sandboxId`).
3. **Boot & CLI Ready (`ensp_pro_start`):** Starts lightweight containers and staggered batches of heavy QEMU appliances (`USG`, `CUSTOM-IPS`, `CUSTOM-DDOS`), polls all device consoles concurrently with incremental readiness progress, and automatically handles first-boot password setup / login banners.
4. **Configure (`ensp_pro_apply`):** Automatically discovers each live device's accepted interface spelling (e.g. YunShan OS `GE1/0/1` vs `GigabitEthernet1/0/1`) and rewrites mismatches transparently (`rewrites`), auto-commits VRP8 candidate edits (`[*host]`), reports unmatched `configDir` files in `skipped`, and gives syntax-family hints if campus commands are sent to `ENSP-CE`.
5. **Verify & Deliver (`ensp_pro_wait`, `ensp_pro_verify`, `ensp_pro_backup`, `ensp_pro_report`, or one-shot `ensp_pro_run_lab`):**
   - Use `ensp_pro_verify` with `preset` (`l2-switching`, `l3-switching`, `routing-ospf`, `firewall-basic`, `connectivity-ping`) or custom `checks`.
   - On eNSP Pro PCs (`PC-CLIENT` / `PC-SERVER` / `PC-DUAL`), the console is Linux bash: use `ifconfig eth0` and `ping -c 4 <ip>` (never Windows `ipconfig`; bash `command not found` is detected and reported as `ok: false`).
   - `ensp_pro_report` writes a 6-chapter Word (`.docx`) delivery report containing the Mermaid topology diagram and an addressing table auto-inferred from live `Vlanif` / interface / PC `ifconfig` state.
