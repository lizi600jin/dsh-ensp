<p align="center">
  <img src="https://raw.githubusercontent.com/lizi600jin/dsh-ensp/HEAD/assets/icon.webp" alt="dsh-ensp" width="180" height="180">
</p>

<p align="center">
  English | <a href="README.md">中文</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-ensp"><img alt="npm" src="https://img.shields.io/npm/v/dsh-ensp?style=flat-square&color=6c5ce7"></a>
  <a href="https://www.npmjs.com/package/dsh-ensp"><img alt="npm downloads" src="https://img.shields.io/npm/dm/dsh-ensp?style=flat-square&color=4b6fff"></a>
  <a href="https://github.com/lizi600jin/dsh-ensp/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/lizi600jin/dsh-ensp?style=flat-square&color=eab308"></a>
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/badge/license-GPL--3.0--or--later-blue?style=flat-square"></a>
</p>

# dsh-ensp

End-to-end automation for Huawei **eNSP** and **eNSP Pro**. Build or deploy topologies, boot devices, push configuration one command at a time, verify convergence, and generate Word delivery reports.

### eNSP Pro Full Automation (REST + STOMP WebSocket)

Zero external dependencies, no browser automation, and no GUI clicking. Drives local offline eNSP Pro VMs and servers directly via HTTPS REST APIs and `/web.socket` STOMP 1.2 consoles, with full support for third-party imported security images (`CUSTOM-IPS`, `CUSTOM-DDOS`):

```bash
export ENSP_PRO_URL=https://<your-ensp-pro-host>:8443   # Agents proactively ask when unset

ensp pro doctor                                                      # Preflight auth, STOMP, and live device catalog (incl. capabilities & IPS/AntiDDoS)
ensp pro status                                                      # List sandboxes and live device types
ensp pro deploy --name lab1 --spec lab.json --dry-run                # Validate models, ports, and links without creating a sandbox
ensp pro deploy --name lab1 --spec lab.json                          # Create sandbox, place devices & links, write PC static IPv4 settings
ensp pro deploy --sandbox 13 --replace --spec lab.json               # Replace topology in-place while preserving sandboxId
ensp pro start  --sandbox 13                                         # Staggered boot + concurrent console readiness with per-device progress (--no-wait supported)
ensp pro apply  --sandbox 13 ./configs --save                        # Line-by-line push: YunShan OS interface auto-normalisation, VRP8 auto-commit, skipped-file reporting
ensp pro verify --sandbox 13 --preset l3-switching                   # Preset/custom assertions (VLAN, Vlanif, PC ifconfig, cross-PC ping)
ensp pro report --sandbox 13 --preset l3-switching --out report.docx # 6-chapter Word report with Mermaid topology and auto-inferred live addressing table
ensp pro run    --spec lab.json --preset l3-switching --report lab.docx  # One-shot full workflow
```

Key eNSP Pro highlights:

- **Automatic YunShan OS interface normalisation**: probes each device's accepted interface names live (`display interface brief` / `display current-configuration`) before pushing, automatically rewriting `GigabitEthernet1/0/1` → `GE1/0/1` and transparently reporting every rewrite in `rewrites` (opt-out with `--no-normalise`).
- **Linux PC (`PC-CLIENT` / `PC-SERVER`) bash mode**: recognises the `PC> ` prompt, catches `command not found` / `bash:` as `ok: false` with actionable hints, parses eNSP Pro dot-padded `ifconfig eth0` output, and adds `-c 4` to bare `ping` commands.
- **Model capability annotations & syntax diagnostics**: `pro doctor` labels every available model with `syntaxFamily` and `capabilities`, and `proApplyConfigs` explains campus-vs-DC syntax mismatches when campus switch commands are pushed to `ENSP-CE`.
- **5 built-in Pro verification presets**: `l2-switching`, `l3-switching`, `routing-ospf`, `firewall-basic`, and `connectivity-ping`, preserving honest three-state verdicts (`pass` / `unverified` / `fail`).
- **Proactive user prompting**: when user-specific inputs such as `ENSP_PRO_URL`, credentials, or target sandbox cannot be auto-detected, tools return `needsUserInput` and instruct the agent to ask the user directly rather than guessing private IPs.
- **Synced across all front ends**: 12 `ensp_pro_*` tools (`ensp_pro_doctor`, `ensp_pro_status`, `ensp_pro_deploy`, `ensp_pro_start`, `ensp_pro_stop`, `ensp_pro_apply`, `ensp_pro_query`, `ensp_pro_wait`, `ensp_pro_verify`, `ensp_pro_backup`, `ensp_pro_report`, `ensp_pro_run_lab`) across MCP, Antigravity, Codex, and DSH. Protocol details live in [`docs/ENSP-PRO-API.md`](docs/ENSP-PRO-API.md).

Multiple front ends share one core:

- **Antigravity native plugin**: ships `plugin.json`, `mcp_config.json`, `rules/AGENTS.md`, and `skills/`; install with `ensp setup antigravity`
- **OpenAI Codex plugin / MCP + Skills**: ships `.codex-plugin/plugin.json`, `.mcp.json`, and `skills/`; install with `ensp setup codex`
- **DeepSeek Harness (DSH) plugin**: native model tools inside a DSH session
- **Universal MCP server**: works with Claude Desktop, Cursor, and any MCP client (Tools, Resources, Prompts)
- **CLI & Node.js library**: scripted batch automation and custom workflows

## Features

### Generate topologies

Writes `.topo` files that eNSP opens and renders correctly. Works with the built-in scenarios or with devices and links you define yourself.

Model and interface layouts live in `src/core/models.mjs` and cover 16 models. When parsing a topology, port names come from the device's own `<interface>` block first; the same model can have a different port layout after an expansion card is added, and that declaration is the only reliable source.

```js
import { twoPcLab, writeTopology } from 'dsh-ensp'

await writeTopology('lab.topo', twoPcLab({ vlan: 10 }))
```

```js
import { buildTopology, autoLayout } from 'dsh-ensp'

const topo = autoLayout(
  buildTopology()
    .add('R1', 'AR2220', { x: 180, y: 120 })
    .add('R2', 'AR2220', { x: 460, y: 260 })
    .link('R1', 'GigabitEthernet0/0/0', 'R2', 'GigabitEthernet0/0/0')
    .finish()
)
```

A few topology rules come from eNSP itself: interface groups must match the model, and link anchors must fall inside the icon bounding box. If any of them is wrong, eNSP opens a blank canvas and reports nothing. See [`docs/ENSP-FORMAT.md`](docs/ENSP-FORMAT.md).

### Start and stop devices

Locates the toolbar buttons automatically, so nothing has to be clicked by hand. After starting, it confirms each device one by one, then minimises the window so the desktop stays usable.

```bash
ensp probe          # re-calibrate the button positions
ensp up lab.topo    # open, start, confirm each device, minimise
ensp show           # bring the window back whenever you want it
ensp stop           # shut every device down
```

The window stays minimised while devices boot and while configuration is pushed, so nothing steals the foreground. When you want to look at the devices or change something by hand, `ensp show` restores the window and brings it to the front; minimise it again afterwards and the run continues unaffected. The command only touches the window, not the topology or the devices.

eNSP allows only one instance. An abnormal exit can leave a zombie process with no threads, which keeps holding the single-instance lock and makes the next start open a blank window. The tool identifies and clears such processes before starting.

### Push configuration

Sends one command at a time and waits for the prompt after each. A prompt only counts once the echo of that command has arrived, so output still draining from the previous command cannot decide the current view. The first error aborts the batch and reports the line, the command and the device's raw output.

A line the device answers with "already exists" (`address already exists`, `VLAN already exists`, `route already exists` and similar) is recorded as skipped rather than failed. Editing one line and re-running is the common loop, and stopping on those lines means the script never reaches the line that actually changed. Every other error still aborts, because a genuine rejection usually means the following lines land on the wrong object.

```js
import { pushConfig } from 'dsh-ensp'

const result = await pushConfig({
  device: 'SW1',
  port: 2000,
  script: `
    system-view
    vlan 10
     quit
    interface GigabitEthernet0/0/1
     port link-type access
     port default vlan 10
     quit
  `,
})

if (!result.ok) {
  console.log(result.failedAt.line, result.failedAt.command, result.failedAt.error)
}
```

### Wait for convergence

Routing protocols converge asynchronously, so a finished push does not mean neighbours are up. Such checks poll until the state is reached or the timeout expires.

```js
import { waitForOspfFull, waitForOspfRoute, waitForOutput } from 'dsh-ensp'

await waitForOspfFull({ port: 2000, neighbourId: '2.2.2.2' })
await waitForOspfRoute({ port: 2000, prefix: '2.2.2.2/32' })
await waitForOutput({ port: 2000, command: 'display ip routing-table', until: /2\.2\.2\.2/ })
```

All three return `{ ok, converged, output, attempts, waitedMs }`. A fixed sleep misjudges on a slow machine and wastes time on a fast one.

### Scenario presets

50 presets cover VLAN, STP, stacking, link aggregation, static routing, RIP, OSPF, BGP, IS-IS, MPLS, multicast, NAT, DHCP, ACL, QoS, port security, IPsec, IPv6, WLAN, firewalls and high availability.

```bash
ensp preset                          # list by difficulty
ensp preset ospf-single              # read one preset
ensp preset --search bgp             # search by keyword
ensp preset campus-network --topo campus.topo   # write that topology
```

Each preset provides three things: the objects to create, the configuration order, and the commands that confirm the result. The actual commands are filled in per device.

Presets ship with a topology blueprint: devices, links and addressing are ready, and `--topo` writes a `.topo` that eNSP opens, with no drawing or address planning needed.

```bash
ensp preset ospf-single --topo ospf-single.topo
ensp up ospf-single.topo
```

The addressing plan can also become commands. `--config` prints the interface and address blocks for each device in the preset. The scope is the addressing plan only: routing protocols, ACLs and VRRP are the exercise itself, so the preset does not write them for you.

```bash
ensp preset ospf-single --config                 # one block per device
ensp preset ospf-single --config ./configs       # one .cfg per device, ready for ensp apply
ensp preset ospf-single --config --json          # the printed form, for scripts
```

45 of the 50 blueprints carry addresses. The five layer 2 presets (`vlan-access`, `trunk-interconnect`, `link-aggregation`, `port-security`, `port-isolation`) have VLANs and ports but nothing to address, and `--config` says so rather than emitting an empty script.

The preset catalogue and the blueprints are both generated and checked. `docs/SCENARIOS.md` is rendered from `src/core/presets.mjs` and `src/core/labs.mjs`; `npm run docs:check` returns non-zero when the two disagree, and CI runs the same check.

```bash
npm run docs          # regenerate docs/SCENARIOS.md
npm run docs:check    # check whether it is stale
```

### Manual chapter index

`src/core/curriculum.json` records the chapter structure of the vendor lab manuals: the learning goals of each chapter, the `display` commands the manual uses to prove the result, and the built-in scenario that covers the same ground. A scenario detail lists the matching chapters, so you can compare your configuration against the official steps.

```bash
ensp preset ospf-lsa-types          # the detail ends with a manual chapter section
ensp preset --syllabus MPLS         # search the chapter index by keyword
```

The manual text is vendor documentation and is not shipped; the index keeps only the structured facts. The generator reads extracted chapter JSON:

```bash
npm run curriculum -- <guides.json>
```

### Device image check

Some models have a catalogue entry without a shipped image, most notably `USG6000V` (its component has to be selected during eNSP installation). Such models can be placed on the canvas and saved to a `.topo`, but eNSP renders the topology and then quits, which shows up as consoles that never answer.

`ensp up` reads `res/items.xml` and the plugin image files before starting the client, and reports models that cannot start together with the missing piece:

```console
$ ensp up firewall-hrp.topo
error: topology uses devices this eNSP installation cannot start:
  USG6000V (FW1, FW2): NGFW 镜像未安装（eNSP 安装时需勾选 USG6000V 组件）

This is not a bug in the topology: eNSP opens it, renders it, then quits. ...
```

`ensp preset ... --topo` prints the same warning, and `ensp_build_topology` returns `unsupportedDevices`. The check only reads local files and does not start eNSP. Per-scenario device lists appear in [docs/SCENARIOS.md](docs/SCENARIOS.md) under the device image line.

Where an image belongs is decided by each model's VirtualBox template, not by a fixed path. `ensp images` reads the disk path out of the template and checks whether the file is there:

```console
$ ensp images
USG6000V: missing E:\Huawei\eNSP\plugin\ngfw\DataBase\vfw_usg.vdi
NE40E: missing E:\Huawei\eNSP\plugin\ne\Database\NE40E.img
...
```

Once you have the image file, one command puts it where this particular machine looks for it and points the plugin's `system.ini` at it:

```console
$ ensp images USG6000V --install D:/downloads/vfw_usg.vdi
installed USG6000V → E:\Huawei\eNSP\plugin\ngfw\DataBase\vfw_usg.vdi (1429741568 bytes)
ImgFile updated in the plugin system.ini
restart eNSP if it is already running
```

The destination comes from the template, so it is correct on a machine that installed eNSP somewhere else. Images are never shipped with this package and never downloaded: the source is a file you already have. A check-only run exits 1 when something is missing, which makes it usable at the top of a startup script.

### Window occlusion check

Starting devices requires clicking eNSP toolbar buttons, and a synthetic click goes to the window that owns that pixel. When another program covers eNSP, the mouse events go there and eNSP receives no input.

Before clicking, the tool checks the owner of the target point with `WindowFromPoint` and skips the click when the owner is not eNSP:

```console
$ ensp up lab.topo
error: eNSP is covered by another window at 1307,426: vmware (unknown).
The mouse events would go to that window, so nothing was clicked.
Bring eNSP to the front (restore it from the taskbar) and try again.
```

Calibration samples the window on a 5 by 4 grid and stops once any sample point belongs to another window. Calibration reads screen pixels, so an occluded window yields another program's pixels. After the click the owner is checked once more.

The tool cannot raise the eNSP window. Windows lets only the process holding foreground rights switch the foreground window, and a cross-process `SetForegroundWindow` is refused. Keep eNSP on top before running.

### Run permissions

This tool must run as administrator.

The eNSP client requires administrator rights and always runs at high integrity. Windows user interface privilege isolation (UIPI) drops input messages sent by lower-integrity processes, and synthetic clicks are among them. At normal privileges `SendInput` reports success but the input queue does not change, so eNSP receives nothing and clicks appear to do nothing. Started as administrator, input injection works.

Administrator rights solve input injection, not window stacking. eNSP still has to stay visible and on top.

Services, scheduled tasks and SSH sessions have no input-injection capability, and elevation does not change that. The `input-injection` check of `ensp doctor` reports whether the current session can be used.

### Doctor

When a start fails, locating the faulty item usually costs more than fixing it. `ensp doctor` splits the environment into seven checks, decides each one, and gives an actionable fix when one fails:

```console
$ ensp doctor --topology lab.topo
[ok  ] ensp-installed: C:\Program Files\Huawei\eNSP\eNSP_Client.exe
[ok  ] virtualbox: C:\Program Files\Oracle\VirtualBox\VBoxManage.exe
[ok  ] console-ports: 2000-2100 free
[warn] memory: 949 MB free (each router needs ~256 MB)
       fix: Close some applications; devices may boot very slowly or fail to start.
[ok  ] device-images: AR2220 available
[FAIL] input-injection: SendInput accepted 2 event(s) but the session last-input tick did not change (session 1, console session 1)
       fix: Run the tool elevated (as administrator) from an interactive desktop session.
[ok  ] anchors: start (987,226) stop (1049,228)
```

The command does not start eNSP; it reads local files and runs one synthetic input probe, so it can run after any failure or before any operation. `--shallow` skips the slower input probe and `--json` prints the full structure. The matching tool is `ensp_doctor`.

The check order is fixed: client executable, VirtualBox, topology images, console ports, input injection, memory, anchors. Fix only the item that fails.

### Verification

A successful push does not mean the lab works. `ensp_verify` reads console ports from the `.topo`, runs the verification commands of that scenario, and judges by output content rather than by whether the command reported an error:

```console
$ ensp verify ospf-single --topology lab.topo
ospf-single · 单区域 OSPF
[curated checks]
[pass] neighbour-full on R1: display ospf peer brief
[pass] ospf-route on R1: display ip routing-table protocol ospf

accepted: 2/2 checks passed
```

48 scenarios have targeted assertions (OSPF needs `Full`, BGP needs `Established`, VRRP needs `Master`/`Backup`, MPLS VPN needs `Established` and a VPN routing table). Those reports say `[curated checks]` and every check is judged on its output. The decision logic lives in `EXPECTATIONS` in `src/core/acceptance.mjs`, and assertions support `contains`, `notContains`, `matches` and `minLines`. The matching tool is `ensp_verify`, and `ensp_scenario` reports whether a scenario has targeted assertions.

The other 2 scenarios have no assertions and only run the verification commands listed in the scenario. The report marks those checks `[skip]`, ends with `unverified`, and exits with code 3 rather than counting them as passes:

```console
$ ensp verify firewall-hrp --topology lab.topo
firewall-hrp · 防火墙双机热备（HRP）
[smoke checks]
[skip] smoke-1 on FW1: display hrp state
         no assertion: this command only had to run
[skip] smoke-2 on FW1: display vrrp
         no assertion: this command only had to run
[skip] smoke-3 on FW1: display session table
         no assertion: this command only had to run

unverified: 3/3 checks had no assertion, 0 passed. Nothing contradicted the expected state, but no output was checked either.
```

Device names in assertions match by device family to the topology you actually have: blueprints use `R1`/`R2` while course assignments may use `RA`/`RB`/`RC`. Verification takes the Nth device in the same prefix family (`R2` takes the second `R*`). When the family has no such name the report says `no console port for device "..."` instead of silently substituting a different device.


Failed assertions are retried automatically. Routing protocols converge after the command returns, and right after `ensp apply` an OSPF neighbour is usually still in `ExStart` or `2-Way`, so a single sample would report a working lab as broken. The default wait is 60 seconds, `--wait` changes it, and a pass records how long it actually waited:

```console
$ ensp verify ospf-single --topology lab.topo
  checking neighbour-full on R1
  waiting 3s for neighbour-full on R1 (not contains "Full")
  ...
[pass] neighbour-full on R1: display ospf peer brief (converged after 27s)
```

Two kinds of failure skip the retry loop because retrying changes nothing: an unreachable console (device not started) and a command VRP rejects (wrong command). The former reports `console unreachable: ... ECONNREFUSED`, the latter reports `VRP rejected the command`; neither is disguised as an assertion mismatch.

The recommended order is `doctor`, `up`, `verify`: doctor decides the environment, up decides the devices, verify decides the configuration effect.

### Lab report

When a finished lab needs a document you can hand in, `ensp report` writes this run out as a Word file:

```console
$ ensp report ospf-single --topology lab.topo --out ospf-single.docx
collecting evidence for ospf-single from lab.topo
  checking neighbour-full on R1
  checking ospf-route on R1
wrote ospf-single.docx (7169 bytes)
verdict: passed (2 passed, 0 failed, 0 unverified of 2)
```

The document has six fixed chapters: goal, topology and addressing, configuration and command list, verification results, problems and conclusion, appendix.

Everything comes from this run rather than from a filled-in template:

| Chapter | Source |
|---|---|
| Topology and addressing | Devices, links and console ports read from the `.topo`; the address table comes from the scenario blueprint |
| Configuration and commands | `display current-configuration` on every device, so the document carries the configuration that actually took effect |
| Verification results | The scenario assertions are re-run and each command's full output is quoted verbatim |
| Problems and conclusion | The scenario's pitfalls plus this run's verdict |

The configuration is quoted from the device, not from the `.cfg` files that were pushed: the file says what was meant, the device says what took effect, and a report is worth more when it records the latter.

The conclusion chapter keeps the same three states as verification. A passing run says "verification passed"; a failing assertion says "verification failed"; a scenario without assertions says the run was not verified and that the chapter cannot serve as proof. `ensp report` exits non-zero only on a definite failure, leaving unverified at 0 so it stays distinct from the exit code 3 of `ensp verify`.

Reports are produced on request. The tool never writes a file by itself after a lab finishes; you name the scenario you want a document for. The matching tool is `ensp_report`.

## Installation

### One-command setup for Antigravity & OpenAI Codex (recommended)

Install globally or run via `npx`. All paths are resolved dynamically on the target machine, with no hardcoded developer paths:

```console
npm install -g dsh-ensp

# Install global Antigravity plugin (~/.gemini/config/plugins/dsh-ensp)
ensp setup antigravity

# Install global OpenAI Codex MCP server + skills (~/.codex/config.toml & ~/.codex/skills/)
ensp setup codex

# Install both Antigravity and Codex
ensp setup all
```

Options:

- `--workspace [DIR]`: install scoped to a project directory (`.agents/plugins/dsh-ensp` or `.codex/config.toml` + `.agents/skills/`)
- `--npx`: emit portable `npx -y dsh-ensp mcp` instead of binding to the local Node binary path
- `--dry-run`: preview actions without modifying files
- `--uninstall`: cleanly remove installed plugin / MCP config and skills
- `ensp setup mcp`: print copy-pasteable JSON / TOML snippets only

> The repository root is also directly consumable as a native plugin bundle for both Antigravity (`plugin.json`, `mcp_config.json`, `rules/AGENTS.md`, `skills/`) and Codex (`.codex-plugin/plugin.json`, `.mcp.json`, `skills/`).

### As a DSH plugin

Search `dsh-ensp` in the plugin market and install it, or:

```console
dsh plugin --profile desktop add dsh-ensp
```

### As a CLI or library

```console
npm install -g dsh-ensp
ensp status
```

### As an MCP server

```json
{
  "mcpServers": {
    "dsh-ensp": {
      "command": "npx",
      "args": ["-y", "dsh-ensp", "mcp"]
    }
  }
}
```

Exposes **33 tools** (21 classic eNSP + 12 eNSP Pro, all with MCP `annotations`), **4 resource endpoints** (`ensp://models`, `ensp://pro-models`, `ensp://scenarios`, `ensp://scenarios/{id}`), and **4 prompt workflows** (`ensp-full-lab`, `ensp-pro-full-lab`, `ensp-troubleshoot`, `ensp-custom-lab`):

- Classic eNSP — environment & window: `ensp_doctor`, `ensp_status`, `ensp_images`, `ensp_probe`, `ensp_show`
- Classic eNSP — topology & scenarios: `ensp_scenarios`, `ensp_scenario`, `ensp_build_topology`, `ensp_inspect_topology`, `ensp_preset_config`
- Classic eNSP — boot, configure & deliver: `ensp_open`, `ensp_start`, `ensp_stop`, `ensp_apply`, `ensp_apply_dir`, `ensp_backup`, `ensp_query`, `ensp_wait`, `ensp_verify` (50 built-in scenarios plus custom `checks`), `ensp_report`, `ensp_run_lab`
- eNSP Pro — end-to-end automation: `ensp_pro_doctor`, `ensp_pro_status`, `ensp_pro_deploy`, `ensp_pro_start`, `ensp_pro_stop`, `ensp_pro_apply`, `ensp_pro_query`, `ensp_pro_wait`, `ensp_pro_verify`, `ensp_pro_backup`, `ensp_pro_report`, `ensp_pro_run_lab`

## Requirements

| Item | Classic eNSP | eNSP Pro |
|---|---|---|
| Transport | Local Windows GUI + Telnet consoles | HTTPS REST API + `/web.socket` STOMP consoles |
| OS | Windows (classic eNSP is Windows-only) | Any OS running Node.js with network access to eNSP Pro |
| Simulator | Classic eNSP + VirtualBox installed | Running eNSP Pro VM or server with `ENSP_PRO_URL` (self-signed TLS & offline packages supported) |
| Node.js | 18 or newer | 18 or newer |
| DSH | 0.2.0 up to `<0.3.0` (`engines.dsh`) | 0.2.0 up to `<0.3.0` (`engines.dsh`) |
| Privileges | Administrator (same integrity level as eNSP) | No administrator privileges or foreground desktop window required |

The eNSP and VirtualBox install locations are detected automatically: `--exe` / `--vbox` first, then the `DSH_ENSP_EXE` / `DSH_VBOX` environment variables, then the registry, then the usual install roots and `PATH`. The registry entries read are the ones the installers actually write: eNSP under `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\eNSP` as `InstallPath`, VirtualBox under `HKLM\SOFTWARE\Oracle\VirtualBox` as `InstallDir`. Nothing needs configuring when either is installed on another drive, and a failed lookup lists every location it tried together with where that location came from.

At 125% or 150% display scaling the tool converts coordinates itself, so no resolution change is needed. If an eNSP upgrade moves the buttons, run `ensp probe` to re-calibrate.

## Quick start

### eNSP Pro quick start

```bash
export ENSP_PRO_URL=https://<your-ensp-pro-host>:8443

ensp pro doctor                                                      # Check auth, STOMP, and live device catalog (incl. third-party IPS/AntiDDoS)
ensp pro deploy --name lab1 --preset two-pc --dry-run                # Preflight topology without creating a sandbox
ensp pro deploy --name lab1 --preset two-pc                          # Deploy sandbox, links, and PC addressing
ensp pro start  --name lab1                                          # Start devices and wait for consoles
ensp pro apply  --name lab1 ./configs --save                         # Push configs (auto-normalises YunShan OS interface names)
ensp pro verify --name lab1 --preset l3-switching                    # Run preset assertions (VLAN, Vlanif, PC ifconfig, ping)
ensp pro report --name lab1 --preset l3-switching --out lab1.docx    # Export 6-chapter Word delivery report
```

### Classic eNSP quick start

Run as administrator (see "Run permissions" above):

```bash
ensp doctor                      # confirm this machine can run a lab
ensp preset ospf-single --topo lab.topo   # write a topology
ensp up lab.topo                 # start the devices
ensp apply ./configs --topology lab.topo --save
ensp verify ospf-single --topology lab.topo   # verify against the scenario
ensp report ospf-single --topology lab.topo --out ospf-single.docx   # write the lab report
ensp stop
```

Timing for one two-area OSPF lab (measured on Windows 11, i5, 150% scaling):

| Stage | Time |
|---|---|
| Write the `.topo` | 2s |
| Open and render the topology | 14s |
| Two AR2220 to a loginable prompt | 64s |
| Push 9 commands to each side | 8s |
| OSPF neighbours to Full | 40s |

## Thanks and licence

### Licence

[GPL-3.0-or-later](LICENSE).

Redistributing a modified version requires:

1. Keeping the copyright notice in `LICENSE`;
2. Naming the original project `dsh-ensp` and its repository <https://github.com/lizi600jin/dsh-ensp> in the source and the accompanying documentation;
3. Licensing the distributed work under GPL-3.0-or-later as well.

None of this applies when you use the project yourself without redistributing it.

MIT and Apache-2.0 were not chosen because both allow a modified version to be distributed closed source, which conflicts with the requirement that modifications also be published.

### Thanks

- Huawei eNSP: the simulator itself.
- The users who reported problems in issues.

## Disclaimer

This project is an automation shell. It contains neither eNSP nor any Huawei software or image. Install eNSP yourself and follow Huawei's licence terms.

Automating a graphical interface carries inherent risk, for example an occluded window, an eNSP upgrade or a change in display scaling. Validate in a non-critical environment first.

## Documentation

| Document | Content |
|---|---|
| [`docs/ENSP-PRO-API.md`](docs/ENSP-PRO-API.md) | eNSP Pro REST API, STOMP console protocol, and third-party image integration |
| [`docs/ENSP-FORMAT.md`](docs/ENSP-FORMAT.md) | Classic eNSP `.topo` format rules |
| [`docs/UI-ANCHORS.md`](docs/UI-ANCHORS.md) | Classic eNSP interface coordinates and startup flow |
| [`docs/SCENARIOS.md`](docs/SCENARIOS.md) | 50 built-in scenario presets |
