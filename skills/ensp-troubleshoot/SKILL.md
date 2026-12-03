---
name: ensp-troubleshoot
description: >-
  Diagnose and repair Huawei eNSP environment and lab failures: missing plugin
  device images (USG6000V, NE40E, CE6800), Administrator/UIPI mouse input blocks,
  occluded windows and toolbar calibration drift, zombie eNSP processes, console
  connection timeouts, and VRP routing/switching non-convergence. Use when an eNSP
  tool fails, devices fail to boot, or verification assertions do not pass.
---

# Huawei eNSP Troubleshooting Runbook

Follow this structured triage order whenever an eNSP automation step fails.

## 1. Environment & GUI Triage

Run `ensp_doctor` (`topology` if available, `deep: true`) and `ensp_status` first.

| Failing Check / Symptom | Root Cause | Action |
|---|---|---|
| `ensp-installed` / `virtualbox` fail | Non-standard install path not in registry/PATH | Ask user for install path; set `ENSP_EXE` / `DSH_ENSP_EXE` or `ENSP_VBOX` / `DSH_VBOX` |
| `device-images` fail or eNSP exits silently after opening `.topo` | Plugin device image missing (`USG6000V`, `NE40E`, `CE6800`, etc.) | Call `ensp_images` to inspect target paths; install user-provided image via `ensp_images` (`model`, `source`) |
| `input-injection` fail | Normal-integrity process cannot send mouse events to elevated eNSP (Windows UIPI), or non-interactive session | Instruct user to restart the agent/terminal **as Administrator** in an interactive desktop session |
| `eNSP is covered by another window` | Another app occludes the eNSP toolbar pixels | Call `ensp_show` or ask the user to bring eNSP to the front and uncover it, then retry |
| Toolbar click misses Start/Stop after DPI change or eNSP upgrade | Cached anchor coordinates are stale | Ensure eNSP is visible and unoccluded, then run `ensp_probe` to recalibrate |
| `console-ports` warn (2000-2100 busy) or blank canvas | Leftover/zombie `eNSP_Client.exe` holding single-instance lock or ports | Run `ensp_stop` or close previous eNSP instance; `ensp_open` clears zero-thread zombies automatically |

## 2. Topology & Config Triage

1. Call `ensp_inspect_topology` (`topology`) to confirm exact device names, models, console ports, and link interfaces.
2. Common topology faults:
   - Serial links wired with wrong model (only `Router`, `AR2240`, `AR3260`, etc. have `Serial` ports).
   - Switch ports numbered from 0 instead of 1 (`S5700` starts at `GigabitEthernet0/0/1`).
   - PC interface named `GigabitEthernet0/0/1` instead of `Ethernet0/0/1`.
3. When `ensp_apply` stops on a command:
   - Read `failedAt.line`, `failedAt.command`, `failedAt.error`, `failedAt.output`.
   - Verify view context (`system-view`, `interface ...`, `ospf 1`, `area 0`, `quit`).
   - Verify feature support on that eNSP model (e.g., eNSP `S5700` does not support VXLAN overlay commands).

## 3. Protocol Non-Convergence Triage

Use `ensp_query` to inspect live device state before changing config:
- Interfaces & L1/L2: `display ip interface brief`, `display interface brief`, `display vlan`, `display port vlan active`, `display eth-trunk`, `display stp brief`
- OSPF: `display ospf peer brief`, `display ospf interface`, `display ospf error`, `display ip routing-table protocol ospf`
- BGP: `display bgp peer`, `display bgp peer verbose`, `display bgp routing-table`
- IS-IS: `display isis peer`, `display isis interface`, `display isis route`
- VRRP / DHCP / NAT / ACL: `display vrrp`, `display ip pool`, `display nat outbound`, `display acl all`
- Full active config: `display current-configuration` (or `ensp_backup` to dump all devices at once)

After applying the minimal fix, re-run `ensp_verify` (or `ensp_wait`) to confirm convergence before concluding.
