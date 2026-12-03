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
import { WAIT_PRESETS } from './core/workflow.mjs'

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const MUTATE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
const MUTATE_IDEMPOTENT = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }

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
