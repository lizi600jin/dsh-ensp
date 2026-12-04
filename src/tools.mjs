/**
 * The single tool table.
 *
 * All front ends publish the same operations: the MCP server (for Antigravity,
 * Codex, Claude Desktop, Cursor, …) as JSON Schema `inputSchema` objects with
 * MCP annotations, and the DSH plugin as a flat `parameters` map. Keeping one
 * authoritative table guarantees names, descriptions, and schemas never drift.
 *
 * @module dsh-ensp/tools
 */

import { MODEL_SPECS } from './core/build.mjs'
import { SCENARIO_IDS } from './core/presets.mjs'
import { PRO_VERIFY_PRESETS } from './core/pro/workflow.mjs'
import { WAIT_PRESETS } from './core/workflow.mjs'

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const MUTATE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
const MUTATE_IDEMPOTENT = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }

const PRO_CONN_PARAMS = {
  url: {
    type: 'string',
    description:
      'eNSP Pro server base URL (e.g. "https://<host>:8443"); defaults to ENSP_PRO_URL. '
      + 'If neither url nor ENSP_PRO_URL is known, ask the user for their server URL instead of guessing an IP.',
  },
  username: { type: 'string', description: 'Optional username (standalone offline VMs authenticate passwordlessly; ask the user only if login requires credentials).' },
  password: { type: 'string', description: 'Optional password when the server requires credential login.' },
  insecure: { type: 'boolean', description: 'Allow self-signed HTTPS certificates (default true).' },
}

const PRO_AUTH_PARAM = {
  type: 'object',
  description: 'Optional device CLI login credentials for USG / IPS / AntiDDoS consoles.',
  additionalProperties: false,
  properties: {
    username: { type: 'string' },
    password: { type: 'string' },
    newPassword: { type: 'string' },
    changePassword: { type: 'boolean' },
  },
}

const PRO_CHECK_ITEMS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    device: { type: 'string' },
    on: { type: 'string' },
    command: { type: 'string' },
    contains: { type: 'string' },
    notContains: { type: 'string' },
    matches: { type: 'string' },
    minLines: { type: 'number' },
  },
}

/**
 * Every tool this package publishes, in publication order.
 *
 * `params` is a flat field map: the key is the argument name and the value is the
 * JSON Schema node for that argument. Every explicit object node declares
 * `additionalProperties: false` so strict schema compilers (DSH, OpenAI/Codex,
 * Gemini/Antigravity) accept the table without friction.
 */
export const TOOL_SPECS = [
  {
    name: 'ensp_status',
    description:
      'Report eNSP state: whether the client is running, its window handle, and the calibrated toolbar anchors. '
      + 'With a topology path, also polls every device console and reports which ones answer VRP.',
    annotations: READ_ONLY,
    required: [],
    params: {
      topology: { type: 'string', description: 'Optional .topo path; when set, each console is probed (max 4s each).' },
    },
  },
  {
    name: 'ensp_build_topology',
    description:
      'Generate a .topo file eNSP can open. Use preset "two-pc" for the built-in two-PC/one-switch lab, '
      + 'scenario to build the topology behind a scenario id, or pass devices and links explicitly '
      + '(links use VRP interface names such as GigabitEthernet0/0/0). Returns the written path and a summary.',
    annotations: MUTATE_IDEMPOTENT,
    required: ['path'],
    params: {
      path: { type: 'string', description: 'Output .topo path.' },
      preset: { type: 'string', enum: ['two-pc'], description: '"two-pc" for the built-in lab.' },
      scenario: { type: 'string', description: 'Scenario id with a topology blueprint, e.g. "ospf-single".' },
      vlan: { type: 'number', description: 'VLAN id for the two-pc preset (default 10).' },
      subnet: { type: 'string', description: 'for preset two-pc (default 192.168.10)' },
      devices: {
        type: 'array',
        description: 'Device list: [{ name, model, x, y }].',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string' },
            model: { type: 'string', enum: Object.keys(MODEL_SPECS) },
            x: { type: 'number' },
            y: { type: 'number' },
            pc: {
              type: 'object',
              additionalProperties: false,
              properties: { ip: { type: 'string' }, gateway: { type: 'string' } },
            },
          },
        },
      },
      links: {
        type: 'array',
        description: 'Link list: [{ a, aPort, b, bPort }]; ports use VRP interface names.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            a: { type: 'string' },
            aPort: { type: 'string' },
            b: { type: 'string' },
            bPort: { type: 'string' },
          },
        },
      },
    },
  },
  {
    name: 'ensp_inspect_topology',
    description:
      'Inspect an existing .topo file without launching eNSP. Resolves every device model, console port, '
      + 'VRP interface name on both ends of every link, local device image compatibility, and a Mermaid diagram.',
    annotations: READ_ONLY,
    required: ['topology'],
    params: {
      topology: { type: 'string', description: 'Path to an existing .topo file.' },
    },
  },
  {
    name: 'ensp_open',
    description:
      'Launch eNSP (or reuse the running instance) and open a topology file. '
      + 'Returns the process id and window handle needed by the other tools.',
    annotations: MUTATE_IDEMPOTENT,
    required: ['topology'],
    params: {
      topology: { type: 'string', description: 'Absolute path to a .topo file.' },
    },
  },
  {
    name: 'ensp_start',
    description:
      'Boot every device in a topology. Calibrates the toolbar by colour, clicks start, then polls each '
      + 'console until VRP answers, so readiness is measured per device rather than assumed. The window is '
      + 'minimised afterwards unless keepWindow is true.',
    annotations: MUTATE,
    required: ['topology'],
    params: {
      topology: { type: 'string', description: 'Absolute path to the .topo file that is currently open.' },
      hwnd: { type: 'string', description: 'optional; located automatically' },
      perDeviceTimeoutMs: { type: 'number', description: 'Per-device readiness ceiling in ms (default 240000).' },
      keepWindow: { type: 'boolean', description: 'Leave the eNSP window visible after starting.' },
    },
  },
  {
    name: 'ensp_stop',
    description: 'Shut down every device in the running topology.',
    annotations: DESTRUCTIVE,
    required: [],
    params: {
      hwnd: { type: 'string', description: 'optional; located automatically' },
    },
  },
  {
    name: 'ensp_apply',
    description:
      'Push a configuration script to one device, one command at a time. Each command is confirmed by its '
      + 'prompt before the next is sent; the first error aborts the batch and reports the line, the command '
      + 'and the raw device output.',
    annotations: MUTATE,
    required: ['port', 'script'],
    params: {
      device: { type: 'string', description: 'Device name, used in the report.' },
      port: { type: 'number', description: 'Console TCP port from the .topo file.' },
      script: { type: 'string', description: 'Configuration text; blank lines and ! / # comments are skipped.' },
      save: { type: 'boolean', description: 'Run save at the end.' },
    },
  },
  {
    name: 'ensp_apply_dir',
    description:
      'Push one .cfg per device from a directory, matching file names to device names. Devices are '
      + 'configured concurrently and one failure does not stop the others.',
    annotations: MUTATE,
    required: ['directory', 'topology'],
    params: {
      directory: { type: 'string', description: 'Directory containing <device>.cfg files.' },
      topology: { type: 'string', description: 'Topology that maps device names to console ports.' },
      save: { type: 'boolean', description: 'Run save on each device afterwards.' },
      concurrency: { type: 'number', description: 'How many devices to configure at once (default 3).' },
    },
  },
  {
    name: 'ensp_query',
    description: 'Run one read-only command on a device console and return its output.',
    annotations: READ_ONLY,
    required: ['port', 'command'],
    params: {
      port: { type: 'number', description: 'Console TCP port.' },
      command: { type: 'string', description: 'One VRP command, e.g. "display ip routing-table".' },
    },
  },
  {
    name: 'ensp_wait',
    description:
      'Poll a device console until a protocol convergence preset (ospf-full, ospf-route, bgp-established, '
      + 'isis-up, vrrp-master, ping) or a custom command assertion succeeds, or until timeout. '
      + 'Stops immediately if VRP rejects the command.',
    annotations: READ_ONLY,
    required: ['port'],
    params: {
      port: { type: 'number', description: 'Console TCP port.' },
      preset: {
        type: 'string',
        enum: Object.keys(WAIT_PRESETS),
        description: 'Built-in convergence preset: ospf-full, ospf-route, bgp-established, isis-up, vrrp-master, ping.',
      },
      target: { type: 'string', description: 'Optional peer Router-ID, prefix, or IP address for presets (required for ping).' },
      command: { type: 'string', description: 'Explicit VRP command (required when preset is omitted).' },
      contains: { type: 'string', description: 'Output must contain this literal substring.' },
      notContains: { type: 'string', description: 'Output must not contain this literal substring.' },
      matches: { type: 'string', description: 'Regular expression pattern (JS regex source) that output must match.' },
      timeoutMs: { type: 'number', description: 'Maximum wait time in ms (default 90000).' },
      intervalMs: { type: 'number', description: 'Delay between probes in ms (default 3000).' },
    },
  },
  {
    name: 'ensp_backup',
    description:
      'Export the live running configuration (display current-configuration) from every console-enabled '
      + 'device in a topology. When outDir is given, writes one <device>.cfg per device ready for ensp_apply_dir.',
    annotations: MUTATE_IDEMPOTENT,
    required: ['topology'],
    params: {
      topology: { type: 'string', description: 'Path to the running .topo file.' },
      outDir: { type: 'string', description: 'Optional directory to write <device>.cfg files into.' },
      devices: {
        type: 'array',
        description: 'Optional subset of device names to back up; omit for all console devices.',
        items: { type: 'string' },
      },
      timeoutMs: { type: 'number', description: 'Per-device command timeout in ms (default 30000).' },
    },
  },
  {
    name: 'ensp_probe',
    description:
      'Re-measure the toolbar anchors and report every colour cluster. Run this after an eNSP upgrade or a '
      + 'change of display scaling; results are cached per window size otherwise.',
    annotations: READ_ONLY,
    required: [],
    params: {
      hwnd: { type: 'string', description: 'optional; located automatically' },
    },
  },
  {
    name: 'ensp_show',
    description:
      'Bring the eNSP window back to the front. Use it after ensp_start minimised the window and you want to '
      + 'watch the lab while it is being configured. Reports whether the window was restored out of the '
      + 'taskbar and whether it ended up in front.',
    annotations: MUTATE_IDEMPOTENT,
    required: [],
    params: {
      hwnd: { type: 'string', description: 'optional; located automatically' },
    },
  },
  {
    name: 'ensp_scenarios',
    description:
      'List or search the built-in configuration scenarios (' + SCENARIO_IDS.length + ' of them, mirroring the labs '
      + 'shipped with eNSP plus verified project scenarios). Each entry is a skeleton: what to create, in what '
      + 'order, and the command that proves it worked, rather than a command dump. Pass syllabus instead to '
      + 'search the vendor manual chapter index: where a topic is taught, and which display command that '
      + 'chapter uses to prove its result.',
    annotations: READ_ONLY,
    required: [],
    params: {
      search: { type: 'string', description: 'Keyword filter, e.g. "ospf" or "vlan".' },
      level: { type: 'string', enum: ['basic', 'intermediate', 'advanced'], description: 'One of basic, intermediate, advanced.' },
      syllabus: { type: 'string', description: 'Keyword to search the vendor manual chapter index, e.g. "MPLS".' },
    },
  },
  {
    name: 'ensp_scenario',
    description:
      'Return one scenario as a step-by-step brief: ordered direction, the verification command for each '
      + 'step, and the known pitfalls. Use this to plan a configuration before touching any device.',
    annotations: READ_ONLY,
    required: ['id'],
    params: {
      id: { type: 'string', description: 'Scenario id, e.g. "ospf-single".' },
    },
  },
  {
    name: 'ensp_images',
    description:
      'Report which plugin device images this installation has, and install one where it is needed. '
      + 'Plugin models (USG6000V, NE40E, NE5000E, NE9000, CX, CE6800, CE12800) ship an image that the '
      + 'eNSP installer may not have included: the client then opens a topology that uses them, renders it, '
      + 'and quits by itself. The destination path is read from the model\'s own VirtualBox template, so it '
      + 'is correct on any machine. Call with no arguments to see what is missing; pass model and source to '
      + 'install one.',
    annotations: MUTATE_IDEMPOTENT,
    required: [],
    params: {
      model: { type: 'string', description: 'plugin model, e.g. "USG6000V"; omit to list every one' },
      source: { type: 'string', description: 'path to the image file to install for that model' },
      overwrite: { type: 'boolean', description: 'replace an image that is already in place' },
    },
  },
  {
    name: 'ensp_doctor',
    description:
      'Check whether this machine can actually run a lab before starting anything: eNSP and '
      + 'VirtualBox presence, missing device images, console ports already in use, free memory, and '
      + 'whether synthetic mouse input reaches this session at all. Every failing check comes with a '
      + 'fix. Never starts eNSP, so it is safe to run first.',
    annotations: READ_ONLY,
    required: [],
    params: {
      topology: { type: 'string', description: 'optional .topo path, so the device images it needs can be checked' },
      deep: { type: 'boolean', description: 'run the slow input-injection probe (default true)' },
    },
  },
  {
    name: 'ensp_verify',
    description:
      'Run acceptance checks against a running lab. Pass a scenario id to use its curated/smoke checks, '
      + 'or pass custom checks (or both) to verify custom topologies with automatic convergence retries. '
      + 'Unasserted smoke checks report unverified (ok is null) rather than passed.',
    annotations: READ_ONLY,
    required: ['topology'],
    params: {
      scenario: { type: 'string', description: 'Scenario id, e.g. "ospf-single" (optional when checks is provided).' },
      topology: { type: 'string', description: 'The .topo file that is running, used for console ports.' },
      checks: {
        type: 'array',
        description: 'Optional custom checks: [{ id?, device, command, contains?, notContains?, matches?, minLines? }].',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string' },
            device: { type: 'string' },
            on: { type: 'string' },
            command: { type: 'string' },
            contains: { type: 'string' },
            notContains: { type: 'string' },
            matches: { type: 'string' },
            minLines: { type: 'number' },
          },
        },
      },
      timeout: { type: 'number', description: 'per-command timeout in ms (default 25000)' },
      wait: { type: 'number', description: 'how long a failing assertion may keep being retried, in ms (default 60000)' },
    },
  },
  {
    name: 'ensp_preset_config',
    description:
      'Return configuration text. Without a scenario it is the built-in two-PC lab; with one it is that scenario blueprint addressing plan, which covers interfaces and addresses only, so routing and policy still come from the scenario steps.',
    annotations: READ_ONLY,
    required: [],
    params: {
      vlan: { type: 'number', description: 'VLAN id for the two-PC lab (default 10).' },
      scenario: {
        type: 'string',
        description: 'Scenario id whose addressing plan to emit instead of the two-PC lab.',
        enum: SCENARIO_IDS,
      },
    },
  },
  {
    name: 'ensp_report',
    description:
      'Write a Word (.docx) delivery report for one scenario of a running lab. It reads each device\'s running '
      + 'configuration, reruns the acceptance checks and keeps their full output, then lays it out in six '
      + 'chapters: purpose, topology and addressing, configuration, verification, problems and conclusion, '
      + 'appendix. The verdict at the top is the same three-state verdict ensp_verify gives, so a lab whose '
      + 'checks had no assertion is reported as unverified rather than passed.',
    annotations: MUTATE_IDEMPOTENT,
    required: ['scenario'],
    params: {
      scenario: { type: 'string', description: 'scenario id, e.g. "ospf-single"', enum: SCENARIO_IDS },
      topology: { type: 'string', description: 'the .topo file that is running, used for devices and console ports' },
      out: { type: 'string', description: 'where to write the .docx (default "<scenario>-report.docx")' },
      timeout: { type: 'number', description: 'per-command timeout in ms (default 25000)' },
      wait: { type: 'number', description: 'how long a failing assertion may keep being retried, in ms (default 60000)' },
    },
  },
  {
    name: 'ensp_run_lab',
    description:
      'Execute a full end-to-end automated eNSP lab workflow in one call: build (or load) topology, run '
      + 'preflight doctor checks, open eNSP and boot every device until VRP answers, push per-device '
      + 'configurations, run convergence-aware verification checks, and optionally generate a Word report. '
      + 'Stops at the first failing phase with structured diagnostics so you can repair and resume.',
    annotations: MUTATE,
    required: ['topology'],
    params: {
      topology: { type: 'string', description: 'Target .topo file path (built if missing or build=true, else loaded).' },
      scenario: { type: 'string', description: 'Optional built-in scenario id (builds its blueprint and runs its checks).' },
      preset: { type: 'string', enum: ['two-pc'], description: 'Optional preset ("two-pc").' },
      devices: {
        type: 'array',
        description: 'Custom topology devices: [{ name, model, x?, y?, pc? }].',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string' },
            model: { type: 'string', enum: Object.keys(MODEL_SPECS) },
            x: { type: 'number' },
            y: { type: 'number' },
            pc: {
              type: 'object',
              additionalProperties: false,
              properties: { ip: { type: 'string' }, gateway: { type: 'string' } },
            },
          },
        },
      },
      links: {
        type: 'array',
        description: 'Custom topology links: [{ a, aPort, b, bPort }].',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            a: { type: 'string' },
            aPort: { type: 'string' },
            b: { type: 'string' },
            bPort: { type: 'string' },
          },
        },
      },
      configs: {
        type: 'array',
        description: 'Per-device configuration scripts: [{ device, script }].',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            device: { type: 'string' },
            script: { type: 'string' },
          },
        },
      },
      configDir: { type: 'string', description: 'Optional directory of <device>.cfg files to push.' },
      usePresetConfig: { type: 'boolean', description: 'Prepend the scenario blueprint addressing script before configs.' },
      checks: {
        type: 'array',
        description: 'Optional custom verification checks: [{ id?, device, command, contains?, notContains?, matches?, minLines? }].',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string' },
            device: { type: 'string' },
            on: { type: 'string' },
            command: { type: 'string' },
            contains: { type: 'string' },
            notContains: { type: 'string' },
            matches: { type: 'string' },
            minLines: { type: 'number' },
          },
        },
      },
      save: { type: 'boolean', description: 'Run save on each configured device.' },
      reportOut: { type: 'string', description: 'Optional .docx output path (requires scenario).' },
      keepWindow: { type: 'boolean', description: 'Leave eNSP visible after booting devices.' },
      skipDoctor: { type: 'boolean', description: 'Skip the preflight environment check.' },
      skipStart: { type: 'boolean', description: 'Skip launching/booting devices (resume on an already-running lab).' },
      skipVerify: { type: 'boolean', description: 'Skip the verification phase.' },
      perDeviceTimeoutMs: { type: 'number', description: 'Per-device boot readiness timeout in ms (default 240000).' },
      verifyWaitMs: { type: 'number', description: 'Convergence retry window for verification in ms (default 60000).' },
    },
  },

  // ------------------------------------------------------------------ eNSP Pro
  {
    name: 'ensp_pro_doctor',
    description:
      'Preflight check an eNSP Pro server: HTTPS reachability, authentication, backend version, STOMP '
      + 'WebSocket broker (/web.socket), available device catalog (including third-party imported IPS '
      + 'and AntiDDoS images), and optional topology model resolution.',
    annotations: READ_ONLY,
    required: [],
    params: {
      ...PRO_CONN_PARAMS,
      models: {
        type: 'array',
        description: 'Optional list of model names (e.g. ["AR", "LSW", "IPS", "AntiDDoS"]) to verify against the live catalog.',
        items: { type: 'string' },
      },
      checkStomp: { type: 'boolean', description: 'Verify STOMP WebSocket console broker connectivity (default true).' },
    },
  },
  {
    name: 'ensp_pro_status',
    description:
      'Inspect an eNSP Pro server: version, sandboxes, available device types (marking third-party '
      + 'custom images such as CUSTOM-IPS and CUSTOM-DDOS), and optionally one sandbox\'s devices, '
      + 'interfaces, links, Mermaid diagram, and live console prompts.',
    annotations: READ_ONLY,
    required: [],
    params: {
      ...PRO_CONN_PARAMS,
      sandboxId: { type: 'number', description: 'Optional sandbox ID to inspect in detail.' },
      sandboxName: { type: 'string', description: 'Optional sandbox name to inspect in detail.' },
      probeConsoles: { type: 'boolean', description: 'When inspecting a sandbox, probe running consoles for CLI prompts.' },
      auth: PRO_AUTH_PARAM,
    },
  },
  {
    name: 'ensp_pro_deploy',
    description:
      'Create an eNSP Pro sandbox and draw its full topology automatically via REST API: devices with '
      + 'normalized canvas layout, links, and PC addressing. Supports built-in scenarios, preset "two-pc", '
      + 'classic .topo files, or custom devices/links including third-party IPS (CUSTOM-IPS) and AntiDDoS (CUSTOM-DDOS).',
    annotations: MUTATE,
    required: [],
    params: {
      ...PRO_CONN_PARAMS,
      name: { type: 'string', description: 'Sandbox name to create (auto-generated when omitted).' },
      sandboxId: { type: 'number', description: 'Optional existing sandbox ID (with replaceExisting=true, replaces topology in-place keeping the same sandboxId).' },
      replaceExisting: { type: 'boolean', description: 'Replace an existing sandbox by name (recreated, returns replaced.from/to) or by sandboxId (in-place, preserves sandboxId).' },
      dryRun: { type: 'boolean', description: 'Validate models, interfaces, link conflicts, and addressing against the live catalog without creating anything.' },
      scenario: { type: 'string', description: 'Built-in scenario ID whose blueprint to deploy.' },
      preset: { type: 'string', enum: ['two-pc'], description: '"two-pc" for the built-in two-PC/one-switch lab.' },
      vlan: { type: 'number', description: 'VLAN id for preset two-pc (default 10).' },
      subnet: { type: 'string', description: 'Subnet prefix for preset two-pc (default 192.168.10).' },
      topologyFile: { type: 'string', description: 'Optional classic .topo file path to import into eNSP Pro.' },
      devices: {
        type: 'array',
        description: 'Custom device list: [{ name, model, x?, y?, pc? }]. Model accepts Pro codes (ENSP-AR, CUSTOM-IPS, CUSTOM-DDOS) or aliases (AR, LSW, USG, IPS, AntiDDoS, PC).',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string' },
            model: { type: 'string' },
            x: { type: 'number' },
            y: { type: 'number' },
            pc: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ip: { type: 'string' },
                mask: { type: 'string' },
                gateway: { type: 'string' },
                dhcp: { type: 'boolean' },
              },
            },
          },
        },
      },
      links: {
        type: 'array',
        description: 'Custom link list: [{ a, aPort?, b, bPort? }]. Ports accept VRP/Pro names or "auto".',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            a: { type: 'string' },
            aPort: { type: 'string' },
            b: { type: 'string' },
            bPort: { type: 'string' },
          },
        },
      },
    },
  },
  {
    name: 'ensp_pro_start',
    description:
      'Boot devices in an eNSP Pro sandbox (staggering heavy QEMU images such as USG, CUSTOM-IPS, '
      + 'and CUSTOM-DDOS), wait until VM/Container state is ready, and poll every console over STOMP '
      + 'until the VRP CLI prompt answers.',
    annotations: MUTATE,
    required: [],
    params: {
      ...PRO_CONN_PARAMS,
      sandboxId: { type: 'number', description: 'Sandbox ID.' },
      sandboxName: { type: 'string', description: 'Sandbox name (alternative to sandboxId).' },
      devices: {
        type: 'array',
        description: 'Optional subset of device names to start; omit for all devices.',
        items: { type: 'string' },
      },
      waitForCli: { type: 'boolean', description: 'Poll STOMP console until CLI prompt answers (default true).' },
      perDeviceTimeoutMs: { type: 'number', description: 'Per-device CLI readiness timeout in ms (default 240000).' },
      vmTimeoutMs: { type: 'number', description: 'VM/Container running state timeout in ms (default 180000).' },
      batchSize: { type: 'number', description: 'Max heavy QEMU devices to start concurrently (default 2).' },
      auth: PRO_AUTH_PARAM,
    },
  },
  {
    name: 'ensp_pro_stop',
    description: 'Stop all or selected devices in an eNSP Pro sandbox.',
    annotations: DESTRUCTIVE,
    required: [],
    params: {
      ...PRO_CONN_PARAMS,
      sandboxId: { type: 'number', description: 'Sandbox ID.' },
      sandboxName: { type: 'string', description: 'Sandbox name (alternative to sandboxId).' },
      devices: {
        type: 'array',
        description: 'Optional subset of device names to stop; omit for all devices.',
        items: { type: 'string' },
      },
    },
  },
  {
    name: 'ensp_pro_apply',
    description:
      'Push CLI configuration scripts to one or more devices in a running eNSP Pro sandbox over '
      + 'STOMP WebSocket consoles, one command at a time with prompt confirmation, VRP8 auto-commit, '
      + 'idempotent no-op handling, and per-line error reporting.',
    annotations: MUTATE,
    required: [],
    params: {
      ...PRO_CONN_PARAMS,
      sandboxId: { type: 'number', description: 'Sandbox ID.' },
      sandboxName: { type: 'string', description: 'Sandbox name (alternative to sandboxId).' },
      configs: {
        type: 'array',
        description: 'Per-device configuration scripts: [{ device, script }].',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            device: { type: 'string' },
            script: { type: 'string' },
          },
        },
      },
      configDir: { type: 'string', description: 'Optional directory of <device>.cfg files.' },
      scenario: { type: 'string', description: 'Optional scenario ID when usePresetConfig is true.' },
      usePresetConfig: { type: 'boolean', description: 'Prepend scenario blueprint addressing commands.' },
      save: { type: 'boolean', description: 'Run save on each device afterwards.' },
      autoCommit: { type: 'boolean', description: 'Automatically run commit on VRP8 devices with uncommitted edits (default true).' },
      normaliseInterfaces: {
        type: 'boolean',
        description:
          'Discover each VRP device\'s real interface spelling (e.g. YunShan OS GE1/0/1 vs GigabitEthernet1/0/1) before pushing and rewrite mismatches transparently (default true).',
      },
      strict: { type: 'boolean', description: 'Fail when configDir contains files whose names do not match any sandbox device (default false; unmatched files are always reported in skipped).' },
      concurrency: { type: 'number', description: 'Max devices configured concurrently (default 3).' },
      auth: PRO_AUTH_PARAM,
    },
  },
  {
    name: 'ensp_pro_query',
    description: 'Run one read-only CLI command on a device in a running eNSP Pro sandbox via STOMP console.',
    annotations: READ_ONLY,
    required: ['device', 'command'],
    params: {
      ...PRO_CONN_PARAMS,
      sandboxId: { type: 'number', description: 'Sandbox ID.' },
      sandboxName: { type: 'string', description: 'Sandbox name (alternative to sandboxId).' },
      device: { type: 'string', description: 'Device name in the sandbox.' },
      command: { type: 'string', description: 'One CLI command, e.g. "display ip interface brief".' },
      timeoutMs: { type: 'number', description: 'Command timeout in ms (default 25000).' },
      auth: PRO_AUTH_PARAM,
    },
  },
  {
    name: 'ensp_pro_wait',
    description:
      'Poll a device in a running eNSP Pro sandbox until a protocol convergence preset '
      + '(ospf-full, ospf-route, bgp-established, isis-up, vrrp-master, ping) or custom output assertion passes.',
    annotations: READ_ONLY,
    required: ['device'],
    params: {
      ...PRO_CONN_PARAMS,
      sandboxId: { type: 'number', description: 'Sandbox ID.' },
      sandboxName: { type: 'string', description: 'Sandbox name (alternative to sandboxId).' },
      device: { type: 'string', description: 'Device name in the sandbox.' },
      preset: {
        type: 'string',
        enum: Object.keys(WAIT_PRESETS),
        description: 'Built-in convergence preset: ospf-full, ospf-route, bgp-established, isis-up, vrrp-master, ping.',
      },
      target: { type: 'string', description: 'Optional peer Router-ID, prefix, or IP address.' },
      command: { type: 'string', description: 'Explicit CLI command (required when preset is omitted).' },
      contains: { type: 'string', description: 'Output must contain this literal substring.' },
      notContains: { type: 'string', description: 'Output must not contain this literal substring.' },
      matches: { type: 'string', description: 'Regular expression source that output must match.' },
      timeoutMs: { type: 'number', description: 'Maximum wait time in ms (default 90000).' },
      intervalMs: { type: 'number', description: 'Delay between probes in ms (default 3000).' },
      auth: PRO_AUTH_PARAM,
    },
  },
  {
    name: 'ensp_pro_verify',
    description:
      'Run convergence-aware acceptance checks against a running eNSP Pro sandbox. Supports built-in '
      + 'scenario assertions, custom checks, or both. Unasserted checks report verified=false honestly.',
    annotations: READ_ONLY,
    required: [],
    params: {
      ...PRO_CONN_PARAMS,
      sandboxId: { type: 'number', description: 'Sandbox ID.' },
      sandboxName: { type: 'string', description: 'Sandbox name (alternative to sandboxId).' },
      scenario: { type: 'string', description: 'Optional scenario ID.' },
      preset: {
        type: 'string',
        enum: PRO_VERIFY_PRESETS,
        description: 'Built-in device-type-aware Pro verification preset (e.g. l2-switching, l3-switching, routing-ospf, firewall-basic, connectivity-ping; includes PC ifconfig & ping -c 4 assertions).',
      },
      checks: {
        type: 'array',
        description: 'Optional custom checks: [{ id?, device, command, contains?, notContains?, matches?, minLines? }].',
        items: PRO_CHECK_ITEMS,
      },
      timeout: { type: 'number', description: 'Per-command timeout in ms (default 25000).' },
      wait: { type: 'number', description: 'Convergence retry window in ms (default 60000).' },
      auth: PRO_AUTH_PARAM,
    },
  },
  {
    name: 'ensp_pro_backup',
    description:
      'Export the live running configuration (display current-configuration) from every console-capable '
      + 'device in an eNSP Pro sandbox, optionally writing <device>.cfg files into outDir.',
    annotations: MUTATE_IDEMPOTENT,
    required: [],
    params: {
      ...PRO_CONN_PARAMS,
      sandboxId: { type: 'number', description: 'Sandbox ID.' },
      sandboxName: { type: 'string', description: 'Sandbox name (alternative to sandboxId).' },
      outDir: { type: 'string', description: 'Optional directory to write <device>.cfg files into.' },
      devices: {
        type: 'array',
        description: 'Optional subset of device names; omit for all console-capable devices.',
        items: { type: 'string' },
      },
      timeoutMs: { type: 'number', description: 'Per-device timeout in ms (default 30000).' },
      auth: PRO_AUTH_PARAM,
    },
  },
  {
    name: 'ensp_pro_report',
    description:
      'Write a 6-chapter Word (.docx) delivery report from a running eNSP Pro sandbox (works for '
      + 'both built-in scenarios and custom topologies including third-party IPS and AntiDDoS).',
    annotations: MUTATE_IDEMPOTENT,
    required: [],
    params: {
      ...PRO_CONN_PARAMS,
      sandboxId: { type: 'number', description: 'Sandbox ID.' },
      sandboxName: { type: 'string', description: 'Sandbox name (alternative to sandboxId).' },
      scenario: { type: 'string', description: 'Optional built-in scenario ID.' },
      preset: {
        type: 'string',
        enum: PRO_VERIFY_PRESETS,
        description: 'Optional built-in Pro verification preset to run and embed in the report.',
      },
      checks: {
        type: 'array',
        description: 'Optional custom verification checks to execute and include in the report.',
        items: PRO_CHECK_ITEMS,
      },
      title: { type: 'string', description: 'Optional custom report title.' },
      goal: { type: 'string', description: 'Optional custom lab objective description.' },
      out: { type: 'string', description: 'Output .docx file path.' },
      timeout: { type: 'number', description: 'Per-command timeout in ms (default 25000).' },
      wait: { type: 'number', description: 'Convergence retry window in ms (default 60000).' },
      auth: PRO_AUTH_PARAM,
    },
  },
  {
    name: 'ensp_pro_run_lab',
    description:
      'Execute a complete end-to-end automated eNSP Pro lab workflow in one call: preflight doctor, '
      + 'create sandbox & draw topology (including third-party IPS & AntiDDoS), boot devices until '
      + 'STOMP consoles answer, push per-device configs, run convergence-aware verification, back up '
      + 'running configs, and generate a Word (.docx) delivery report.',
    annotations: MUTATE,
    required: [],
    params: {
      ...PRO_CONN_PARAMS,
      name: { type: 'string', description: 'Sandbox name to create (or reuse when sandboxId is passed).' },
      sandboxId: { type: 'number', description: 'Optional existing sandbox ID (skips deploy when set).' },
      sandboxName: { type: 'string', description: 'Optional existing sandbox name (when skipDeploy=true).' },
      replaceExisting: { type: 'boolean', description: 'Delete and recreate if a sandbox with the same name exists.' },
      scenario: { type: 'string', description: 'Optional built-in scenario ID.' },
      preset: { type: 'string', enum: ['two-pc'], description: 'Optional topology preset ("two-pc").' },
      verifyPreset: {
        type: 'string',
        enum: PRO_VERIFY_PRESETS,
        description: 'Optional built-in Pro verification preset (l2-switching, l3-switching, routing-ospf, firewall-basic, connectivity-ping).',
      },
      topologyFile: { type: 'string', description: 'Optional classic .topo file path to deploy into eNSP Pro.' },
      devices: {
        type: 'array',
        description: 'Custom topology devices: [{ name, model, x?, y?, pc? }].',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string' },
            model: { type: 'string' },
            x: { type: 'number' },
            y: { type: 'number' },
            pc: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ip: { type: 'string' },
                mask: { type: 'string' },
                gateway: { type: 'string' },
                dhcp: { type: 'boolean' },
              },
            },
          },
        },
      },
      links: {
        type: 'array',
        description: 'Custom topology links: [{ a, aPort?, b, bPort? }].',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            a: { type: 'string' },
            aPort: { type: 'string' },
            b: { type: 'string' },
            bPort: { type: 'string' },
          },
        },
      },
      configs: {
        type: 'array',
        description: 'Per-device CLI configuration scripts: [{ device, script }].',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            device: { type: 'string' },
            script: { type: 'string' },
          },
        },
      },
      configDir: { type: 'string', description: 'Optional directory of <device>.cfg files.' },
      usePresetConfig: { type: 'boolean', description: 'Prepend scenario blueprint addressing commands.' },
      checks: {
        type: 'array',
        description: 'Optional custom verification checks.',
        items: PRO_CHECK_ITEMS,
      },
      save: { type: 'boolean', description: 'Run save on each configured device.' },
      autoCommit: { type: 'boolean', description: 'Auto-commit VRP8 candidate configs (default true).' },
      normaliseInterfaces: { type: 'boolean', description: 'Auto-rewrite interface names to each live device\'s real spelling (default true).' },
      backupDir: { type: 'string', description: 'Optional directory to back up live <device>.cfg files.' },
      reportOut: { type: 'string', description: 'Optional .docx delivery report path.' },
      reportTitle: { type: 'string', description: 'Optional custom report title.' },
      reportGoal: { type: 'string', description: 'Optional custom report goal.' },
      skipDoctor: { type: 'boolean', description: 'Skip preflight doctor check.' },
      skipDeploy: { type: 'boolean', description: 'Skip creating sandbox/topology (resume on existing sandbox).' },
      skipStart: { type: 'boolean', description: 'Skip booting devices (resume on already-running sandbox).' },
      skipVerify: { type: 'boolean', description: 'Skip verification phase.' },
      stopAfter: { type: 'boolean', description: 'Stop all devices after delivery completes.' },
      perDeviceTimeoutMs: { type: 'number', description: 'Per-device CLI readiness timeout in ms (default 240000).' },
      verifyWaitMs: { type: 'number', description: 'Convergence retry window in ms (default 60000).' },
      batchSize: { type: 'number', description: 'Max heavy QEMU devices started concurrently (default 2).' },
      auth: PRO_AUTH_PARAM,
    },
  },
]

/** Registry-time name list, in publication order. */
export const TOOL_NAMES = TOOL_SPECS.map((t) => t.name)

/**
 * Build a JSON Schema object for MCP's `inputSchema`.
 *
 * The properties are deep-copied so neither front end can mutate the shared
 * table. `required` reflects the spec's mandatory fields when provided.
 *
 * @param {object} params - flat field map from a `TOOL_SPECS` entry
 * @param {string[]} [required=[]]
 */
export function toInputSchema(params, required = []) {
  return { type: 'object', properties: structuredClone(params), required: [...required] }
}
