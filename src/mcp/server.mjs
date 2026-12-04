#!/usr/bin/env node
/**
 * MCP server for dsh-ensp.
 *
 * Exposes the full eNSP automation surface over stdio JSON-RPC 2.0 so
 * Antigravity, OpenAI Codex, Claude Desktop, Cursor, and any other MCP client
 * can drive an eNSP lab end to end.
 *
 * Capabilities:
 *   - tools     (21 tools with JSON Schema `required` fields + MCP annotations)
 *   - resources (`ensp://models`, `ensp://scenarios`, `ensp://scenarios/<id>`)
 *   - prompts   (`ensp-full-lab`, `ensp-troubleshoot`, `ensp-custom-lab`)
 *
 * Zero external dependencies: keeps the published npm tarball small and startup
 * fast on Windows.
 *
 * @module dsh-ensp/mcp
 */

import { realpathSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildTopology, twoPcLab, twoPcLabConfig, autoLayout, MODEL_SPECS } from '../core/build.mjs'
import { describePorts } from '../core/models.mjs'
import { readTopology, writeTopology, summarise } from '../core/topology.mjs'
import {
  LAB_IDS,
  buildScenarioTopology,
  hasLab,
  labAddressing,
  labDevices,
} from '../core/labs.mjs'
import { countLabConfigs, hasLabConfig, labConfigScript } from '../core/labconfig.mjs'
import { checkTopologySupport, pluginMediaPlan, pluginModels, installPluginMedia } from '../core/compat.mjs'
import {
  enspPid,
  locateWindow,
  launchEnsp,
  showEnsp,
  startAllDevices,
  stopAllDevices,
  waitForConsole,
} from '../core/launcher.mjs'
import { calibrateAnchors, inspectAnchors, DEFAULT_ANCHORS } from '../core/calibrate.mjs'
import { doctor, modelsOf } from '../core/doctor.mjs'
import { runAcceptance, hasChecks, formatAcceptance } from '../core/acceptance.mjs'
import { curriculumFor, renderCurriculum, searchCurriculum } from '../core/curriculum.mjs'
import { pushConfig, pushConfigMany, queryDevice } from '../core/provision.mjs'
import { writeReport } from '../core/report.mjs'
import { inspectTopology, backupConfigs, waitForCondition, runLabWorkflow } from '../core/workflow.mjs'
import {
  PRO_MODEL_ALIASES,
  proApplyConfigs,
  proBackupConfigs,
  proDeployTopology,
  proDoctor,
  proQueryDevice,
  proRunLab,
  proStartDevices,
  proStatus,
  proStopDevices,
  proVerifyLab,
  proWaitForCondition,
  proWriteReport,
} from '../core/pro/index.mjs'
import { SCENARIOS, SCENARIO_IDS, byLevel, renderScenario, searchScenarios } from '../core/presets.mjs'
import { PACKAGE_NAME, VERSION } from '../core/version.mjs'
import { TOOL_SPECS, toInputSchema } from '../tools.mjs'

const SERVER_INFO = { name: PACKAGE_NAME, version: VERSION }

/**
 * Tool handlers, keyed by name.
 *
 * Names, descriptions, parameter schemas and MCP annotations live in
 * `../tools.mjs` so the MCP table and the DSH plugin table cannot drift apart.
 */
const HANDLERS = {
  async ensp_status({ topology }) {
    const pid = enspPid()
    if (!pid) return { running: false }
    const hwnd = locateWindow(pid)
    const anchors = hwnd ? calibrateAnchors(hwnd) : null
    const out = {
      running: true,
      pid,
      hwnd,
      anchors: anchors ? { start: anchors.start, stop: anchors.stop, method: anchors.method } : null,
    }
    if (topology) {
      const topo = await readTopology(topology)
      out.devices = await Promise.all(
        topo.devices
          .filter((d) => d.comPort)
          .map(async (d) => {
            const r = await waitForConsole({ port: d.comPort, timeoutMs: 4000 })
            return { name: d.name, port: d.comPort, ready: r.ready, prompt: r.prompt }
          }),
      )
    }
    return out
  },
  async ensp_build_topology(args) {
    if (!args.path) throw new Error('path is required')
    let topo
    if (args.scenario) {
      if (!hasLab(args.scenario)) {
        throw new Error(
          `scenario "${args.scenario}" has no topology blueprint; ${LAB_IDS.length} of ${SCENARIO_IDS.length} have one: ${LAB_IDS.join(', ')}`,
        )
      }
      topo = buildScenarioTopology(args.scenario)
    } else if (args.preset === 'two-pc' || (!args.devices && !args.links)) {
      topo = twoPcLab({ vlan: args.vlan ?? 10, subnet: args.subnet ?? '192.168.10' })
    } else {
      const b = buildTopology()
      for (const d of args.devices ?? []) b.add(d.name, d.model, { x: d.x, y: d.y, pc: d.pc })
      for (const l of args.links ?? []) b.link(l.a, l.aPort, l.b, l.bPort)
      topo = autoLayout(b.finish())
    }
    const target = path.resolve(args.path)
    await writeTopology(target, topo)
    const support = checkTopologySupport(topo)
    return {
      path: target,
      ...summarise(topo),
      ...(args.scenario
        ? { scenario: args.scenario, devices: labDevices(args.scenario), addressing: labAddressing(args.scenario) }
        : {}),
      ...(support.ok ? {} : { unsupportedDevices: support.blocked }),
    }
  },
  async ensp_inspect_topology({ topology }) {
    if (!topology) throw new Error('topology is required')
    return inspectTopology(topology)
  },
  async ensp_open({ topology }) {
    if (!topology) throw new Error('topology is required')
    const launched = await launchEnsp({ topology: path.resolve(topology) })
    return { pid: launched.pid, hwnd: launched.hwnd, reused: Boolean(launched.reused) }
  },
  async ensp_start(args) {
    if (!args.topology) throw new Error('topology is required')
    const topo = await readTopology(path.resolve(args.topology))
    const hwnd = args.hwnd ?? locateWindow(enspPid())
    if (!hwnd) throw new Error('eNSP window not found; call ensp_open first')
    const result = await startAllDevices({
      devices: topo.devices,
      hwnd,
      perDeviceTimeoutMs: args.perDeviceTimeoutMs ?? 240000,
      minimise: !args.keepWindow,
    })
    return {
      allReady: result.allReady,
      ready: result.ready,
      total: result.total,
      anchors: result.anchors,
      devices: result.devices.map((d) => ({ name: d.name, port: d.port, ready: d.ready, prompt: d.prompt, waitedMs: d.waitedMs })),
    }
  },
  async ensp_stop({ hwnd }) {
    const target = hwnd ?? locateWindow(enspPid())
    if (!target) throw new Error('eNSP window not found')
    const r = stopAllDevices(target)
    return { clicked: r.ok, anchors: r.anchors, detail: r.detail }
  },
  async ensp_apply({ device, port, script, save }) {
    if (!port) throw new Error('port is required')
    const r = await pushConfig({ device: device ?? 'device', port, script: script ?? '', save: Boolean(save) })
    return {
      ok: r.ok,
      applied: r.applied,
      total: r.total,
      saved: r.saved,
      durationMs: r.durationMs,
      failedAt: r.failedAt,
    }
  },
  async ensp_apply_dir(args) {
    if (!args.directory || !args.topology) throw new Error('directory and topology are required')
    const topo = await readTopology(path.resolve(args.topology))
    const consoles = new Map(topo.devices.filter((d) => d.comPort).map((d) => [d.name, d.comPort]))
    const files = (await readdir(args.directory)).filter((f) => /\.(cfg|txt)$/i.test(f))
    const targets = []
    for (const file of files) {
      const device = file.replace(/\.(cfg|txt)$/i, '')
      const port = consoles.get(device)
      if (!port) continue
      targets.push({ device, port, script: await readFile(path.join(args.directory, file), 'utf8') })
    }
    const results = await pushConfigMany({
      targets,
      concurrency: args.concurrency ?? 3,
      save: Boolean(args.save),
    })
    return {
      configured: results.filter((r) => r.ok).length,
      total: results.length,
      results: results.map((r) => ({ device: r.device, ok: r.ok, applied: r.applied, total: r.total, failedAt: r.failedAt })),
    }
  },
  async ensp_query({ port, command }) {
    if (!port || !command) throw new Error('port and command are required')
    const r = await queryDevice({ port, command })
    return { ok: r.ok, output: r.output, error: r.error }
  },
  async ensp_wait(args) {
    return waitForCondition(args)
  },
  async ensp_backup(args) {
    return backupConfigs(args)
  },
  async ensp_probe({ hwnd }) {
    const target = hwnd ?? locateWindow(enspPid())
    if (!target) throw new Error('eNSP window not found')
    const r = inspectAnchors(target)
    return { window: r.window, green: r.green, red: r.red, resolved: r.resolved, defaults: DEFAULT_ANCHORS }
  },
  async ensp_show({ hwnd }) {
    const target = hwnd ?? locateWindow(enspPid())
    if (!target) throw new Error('eNSP window not found')
    return showEnsp(target)
  },
  async ensp_scenarios({ search, level, syllabus }) {
    if (syllabus) return searchCurriculum(syllabus)
    const groups = byLevel()
    let ids = level ? groups[level] ?? [] : SCENARIO_IDS
    if (search) {
      const matched = new Set(searchScenarios(search).map((h) => h.id))
      ids = ids.filter((id) => matched.has(id))
    }
    return ids.map((id) => ({
      id,
      title: SCENARIOS[id].title,
      level: SCENARIOS[id].level,
      goal: SCENARIOS[id].goal,
      devices: SCENARIOS[id].devices,
      source: SCENARIOS[id].source,
    }))
  },
  async ensp_scenario({ id }) {
    if (!SCENARIOS[id]) throw new Error(`unknown scenario "${id}"`)
    return {
      id,
      brief: renderScenario(id) + renderCurriculum(id),
      data: SCENARIOS[id],
      hasTopology: hasLab(id),
      hasCuratedChecks: hasChecks(id),
      ...(hasLab(id) ? { devices: labDevices(id), addressing: labAddressing(id) } : {}),
      curriculum: curriculumFor(id),
    }
  },
  async ensp_images({ model, source, overwrite }) {
    if (source) {
      if (!model) throw new Error('model is required when installing an image')
      return installPluginMedia(model, source, { overwrite: overwrite === true })
    }
    const models = model ? [model] : pluginModels()
    const plans = models.map((name) => pluginMediaPlan(name))
    return { models: plans, ready: plans.every((plan) => plan.ready) }
  },
  async ensp_doctor({ topology, deep }) {
    let models
    if (topology) models = modelsOf(await readTopology(topology))
    return doctor({ models, deep: deep !== false })
  },
  async ensp_verify({ scenario, checks, topology, timeout, wait }) {
    if (!scenario && !(checks && checks.length)) throw new Error('scenario or checks is required')
    if (!topology) throw new Error('topology is required: pass the .topo file that is running')
    const report = await runAcceptance({ id: scenario, checks, topology, timeoutMs: timeout, waitMs: wait })
    return {
      ...report,
      verified: report.ok !== null,
      summary: formatAcceptance(report),
    }
  },
  async ensp_preset_config({ vlan, scenario }) {
    if (!scenario) return { script: twoPcLabConfig({ vlan: vlan ?? 10 }) }
    if (!hasLabConfig(scenario)) {
      throw new Error(`scenario "${scenario}" has no addressing plan; ${countLabConfigs()} of them have one`)
    }
    return { script: labConfigScript(scenario) }
  },
  async ensp_report({ scenario, topology, out, timeout, wait }) {
    if (!scenario) throw new Error('scenario is required')
    const result = await writeReport({ id: scenario, topology, out, timeoutMs: timeout, waitMs: wait })
    return {
      path: result.path,
      bytes: result.bytes,
      scenario: result.evidence.id,
      title: result.evidence.title,
      verdict: result.evidence.verdict,
      devices: result.evidence.devices.length,
      checks: result.evidence.checks.length,
    }
  },
  async ensp_run_lab(args) {
    return runLabWorkflow(args)
  },

  // ------------------------------------------------------------------ eNSP Pro
  async ensp_pro_doctor(args) {
    return proDoctor(args)
  },
  async ensp_pro_status(args) {
    return proStatus(args)
  },
  async ensp_pro_deploy(args) {
    return proDeployTopology(args)
  },
  async ensp_pro_start(args) {
    return proStartDevices(args)
  },
  async ensp_pro_stop(args) {
    return proStopDevices(args)
  },
  async ensp_pro_apply(args) {
    return proApplyConfigs(args)
  },
  async ensp_pro_query(args) {
    return proQueryDevice(args)
  },
  async ensp_pro_wait(args) {
    return proWaitForCondition(args)
  },
  async ensp_pro_verify(args) {
    const report = await proVerifyLab({ ...args, timeoutMs: args.timeout, waitMs: args.wait })
    return {
      ...report,
      summary: formatAcceptance(report),
    }
  },
  async ensp_pro_backup(args) {
    return proBackupConfigs(args)
  },
  async ensp_pro_report(args) {
    const result = await proWriteReport({ ...args, timeoutMs: args.timeout, waitMs: args.wait })
    return {
      path: result.path,
      bytes: result.bytes,
      sandboxId: result.sandboxId,
      sandboxName: result.sandboxName,
      scenario: result.evidence.id,
      title: result.evidence.title,
      verdict: result.verdict,
      devices: result.evidence.devices.length,
      checks: result.evidence.checks.length,
    }
  },
  async ensp_pro_run_lab(args) {
    return proRunLab(args)
  },
}

/**
 * The published tool table: shared specs plus the local handlers.
 *
 * Exported so the tests can compare it with what the DSH plugin registers.
 */
export const TOOLS = TOOL_SPECS.map((spec) => ({
  name: spec.name,
  description: spec.description,
  inputSchema: toInputSchema(spec.params, spec.required),
  annotations: spec.annotations,
  run: HANDLERS[spec.name],
}))

// ---------------------------------------------------------------------------
// MCP Resources
// ---------------------------------------------------------------------------

export const RESOURCES = [
  {
    uri: 'ensp://models',
    name: 'Supported eNSP Device Models',
    description: 'Every supported eNSP model and its valid VRP interface names and console support.',
    mimeType: 'application/json',
  },
  {
    uri: 'ensp://scenarios',
    name: 'Built-in eNSP Scenarios',
    description: `All ${SCENARIO_IDS.length} built-in Huawei eNSP lab scenarios with difficulty, blueprint, and assertion availability.`,
    mimeType: 'application/json',
  },
  {
    uri: 'ensp://pro-models',
    name: 'eNSP Pro Model Alias Table',
    description: 'Model alias mapping from canonical / Classic / security names (including third-party IPS and AntiDDoS) to eNSP Pro device templates.',
    mimeType: 'application/json',
  },
]

export const RESOURCE_TEMPLATES = [
  {
    uriTemplate: 'ensp://scenarios/{id}',
    name: 'eNSP Scenario Brief',
    description: 'Detailed configuration plan, addressing blueprint, and official curriculum mapping for one scenario.',
    mimeType: 'text/markdown',
  },
]

export function readResource(uri) {
  if (uri === 'ensp://models') {
    const data = Object.entries(MODEL_SPECS).map(([model, spec]) => ({
      model,
      console: Boolean(spec.console),
      ports: describePorts(model),
      groups: spec.groups,
    }))
    return [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }]
  }
  if (uri === 'ensp://scenarios') {
    const data = SCENARIO_IDS.map((id) => ({
      id,
      title: SCENARIOS[id].title,
      level: SCENARIOS[id].level,
      goal: SCENARIOS[id].goal,
      hasTopology: hasLab(id),
      hasAddressingConfig: hasLabConfig(id),
      hasCuratedChecks: hasChecks(id),
    }))
    return [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }]
  }
  if (uri === 'ensp://pro-models') {
    return [{ uri, mimeType: 'application/json', text: JSON.stringify(PRO_MODEL_ALIASES, null, 2) }]
  }
  const m = /^ensp:\/\/scenarios\/([a-z0-9-]+)$/i.exec(uri)
  if (m) {
    const id = m[1]
    if (!SCENARIOS[id]) throw new Error(`unknown scenario resource: ${uri}`)
    const text = renderScenario(id) + renderCurriculum(id)
    return [{ uri, mimeType: 'text/markdown', text }]
  }
  throw new Error(`unknown resource uri: ${uri}`)
}

// ---------------------------------------------------------------------------
// MCP Prompts
// ---------------------------------------------------------------------------

export const PROMPTS = [
  {
    name: 'ensp-full-lab',
    description: 'Run a full automated Huawei eNSP lab workflow: preflight, build topology, boot devices, push configs, verify convergence, and optionally generate a Word report.',
    arguments: [
      { name: 'scenario', description: 'Scenario ID (e.g. ospf-single) or natural-language requirement.', required: true },
      { name: 'output_dir', description: 'Directory for .topo, .cfg, and optional .docx report (default: current directory).', required: false },
    ],
  },
  {
    name: 'ensp-troubleshoot',
    description: 'Diagnose and repair an eNSP lab or environment issue (missing images, UIPI elevation, occluded window, console timeout, or protocol non-convergence).',
    arguments: [
      { name: 'topology', description: 'Path to the .topo file being debugged (optional).', required: false },
      { name: 'symptom', description: 'Observed error or symptom.', required: false },
    ],
  },
  {
    name: 'ensp-custom-lab',
    description: 'Design, build, configure, and verify a custom Huawei eNSP lab from natural-language network requirements.',
    arguments: [
      { name: 'requirements', description: 'Network topology, protocols, addressing, and acceptance goals.', required: true },
    ],
  },
  {
    name: 'ensp-pro-full-lab',
    description: 'Run a full automated Huawei eNSP Pro lab over REST + STOMP WebSocket (including third-party IPS and AntiDDoS images): preflight, deploy topology, boot devices, push configs, verify convergence, and generate a Word delivery report.',
    arguments: [
      { name: 'url', description: 'eNSP Pro server base URL (e.g. https://<host>:8443).', required: false },
      { name: 'requirements', description: 'Scenario ID or custom topology/security requirements.', required: true },
    ],
  },
]

export function getPrompt(name, args = {}) {
  if (name === 'ensp-full-lab') {
    const scenario = args.scenario || '<scenario-id>'
    const outDir = args.output_dir || '.'
    return {
      description: 'End-to-end Huawei eNSP lab automation workflow',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              `Run a complete automated Huawei eNSP lab for "${scenario}" using output directory "${outDir}".\n\n` +
              'Follow this sequence:\n' +
              '1. Inspect the scenario (`ensp_scenarios` / `ensp_scenario`) to get the topology blueprint, addressing plan, and steps.\n' +
              '2. Build the `.topo` file (`ensp_build_topology`) and check `unsupportedDevices`.\n' +
              '3. Run `ensp_doctor` against the `.topo` file. If any check fails, stop and show the exact fix.\n' +
              '4. Open eNSP (`ensp_open`) and boot all devices (`ensp_start`), waiting until every console answers VRP.\n' +
              '5. Push complete VRP configurations per device (`ensp_apply` or `ensp_run_lab`), fixing any line error reported in `failedAt`.\n' +
              '6. Wait for convergence and run `ensp_verify` until verified (never claim pass if `verified` is false).\n' +
              '7. Offer to generate the Word report (`ensp_report`) and back up running configs (`ensp_backup`).',
          },
        },
      ],
    }
  }
  if (name === 'ensp-troubleshoot') {
    const topo = args.topology ? ` for topology "${args.topology}"` : ''
    const symptom = args.symptom ? `\nReported symptom: ${args.symptom}` : ''
    return {
      description: 'Diagnose and repair eNSP environment or lab faults',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              `Troubleshoot the Huawei eNSP environment and lab${topo}.${symptom}\n\n` +
              '1. Run `ensp_doctor` (with `topology` if provided) and `ensp_status`.\n' +
              '2. If a `.topo` file exists, run `ensp_inspect_topology` to verify models, links, console ports, and image availability.\n' +
              '3. For running devices, inspect protocol state with `ensp_query` (`display ip interface brief`, `display ospf peer brief`, `display bgp peer`, `display ip routing-table`).\n' +
              '4. Explain the root cause clearly and provide or apply the minimal fix.',
          },
        },
      ],
    }
  }
  if (name === 'ensp-custom-lab') {
    const req = args.requirements || '(ask the user for topology and protocol requirements)'
    return {
      description: 'Design and automate a custom Huawei eNSP lab',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              `Design, build, configure, and self-verify a custom Huawei eNSP lab for these requirements:\n${req}\n\n` +
              '1. Read `ensp://models` to ensure every device model and VRP interface name is valid (`AR2220` GE0/0/0..2, `S5700` GE0/0/1..24, `PC` Ethernet0/0/1, `Router` Serial0/0/0..1).\n' +
              '2. Build the `.topo` file with `ensp_build_topology`, then inspect it with `ensp_inspect_topology`.\n' +
              '3. Run `ensp_doctor`, then `ensp_open` + `ensp_start` (or `ensp_run_lab`).\n' +
              '4. Push per-device VRP configs and verify with custom assertions in `ensp_verify` (`checks` array) and/or `ensp_wait`.',
          },
        },
      ],
    }
  }
  if (name === 'ensp-pro-full-lab') {
    const req = args.requirements || '(ask the user for topology and protocol requirements)'
    const urlLine = args.url
      ? `Target eNSP Pro server: ${args.url}\n\n`
      : 'Before calling any ensp_pro_* tool, check if ENSP_PRO_URL is set or if the user already gave their eNSP Pro URL. If unknown, proactively ASK the user for their eNSP Pro URL (e.g. https://<ip>:8443) and any non-discoverable details (credentials if not standalone, target sandbox, or third-party image paths) — never guess an IP.\n\n'
    return {
      description: 'End-to-end Huawei eNSP Pro automation workflow',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              `${urlLine}Automate this Huawei eNSP Pro lab end to end:\n${req}\n\n` +
              '1. Run `ensp_pro_doctor` (and `ensp_pro_status`) to verify server reachability, auth, STOMP /web.socket, and live device catalog with syntax families (ENSP-LSW campus L2/L3 vs ENSP-CE DC switch, PC-CLIENT Linux bash, third-party CUSTOM-IPS / CUSTOM-DDOS).\n' +
              '2. Preview the topology with `ensp_pro_deploy` (`dryRun: true`) when building custom labs, then deploy (or run all phases via `ensp_pro_run_lab`).\n' +
              '3. Boot devices with `ensp_pro_start` and confirm every VRP & PC console is ready.\n' +
              '4. Push per-device CLI scripts with `ensp_pro_apply` (automatically rewrites GigabitEthernet -> GE for YunShan OS and commits VRP8 candidate edits; inspect `rewrites` and `skipped`).\n' +
              '5. Verify with `ensp_pro_verify` (`preset`: l2-switching / l3-switching / routing-ospf / firewall-basic / connectivity-ping, or custom checks; on Linux PCs use `ifconfig eth0` and `ping -c 4 <ip>`, never `ipconfig`).\n' +
              '6. Back up live configs (`ensp_pro_backup`) and generate a 6-chapter Word delivery report (`ensp_pro_report` includes Mermaid topology and auto-inferred addressing table).',
          },
        },
      ],
    }
  }
  throw new Error(`unknown prompt: ${name}`)
}

// ---------------------------------------------------------------------------
// JSON-RPC plumbing
// ---------------------------------------------------------------------------

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function replyError(id, code, message, data) {
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } })
}

/**
 * Handle one decoded JSON-RPC 2.0 request and return the response message (or
 * `null` for notifications). Exported so unit tests can exercise the full MCP
 * protocol in-process without spawning a child process.
 */
export async function dispatchRequest(request) {
  if (!request || typeof request !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } }
  }
  const { id, method, params } = request

  // Notifications have no `id` and must never receive a response.
  if (id === undefined) {
    return null
  }

  switch (method) {
    case 'initialize':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion ?? '2024-11-05',
          capabilities: {
            tools: {},
            resources: {},
            prompts: {},
          },
          serverInfo: SERVER_INFO,
        },
      }

    case 'tools/list':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: TOOLS.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
            ...(t.annotations ? { annotations: t.annotations } : {}),
          })),
        },
      }

    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === params?.name)
      if (!tool) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool: ${params?.name}` } }
      }
      try {
        const value = await tool.run(params.arguments ?? {})
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
            isError: false,
          },
        }
      } catch (error) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `error: ${error.message}` }],
            isError: true,
          },
        }
      }
    }

    case 'resources/list':
      return { jsonrpc: '2.0', id, result: { resources: RESOURCES } }

    case 'resources/templates/list':
      return { jsonrpc: '2.0', id, result: { resourceTemplates: RESOURCE_TEMPLATES } }

    case 'resources/read': {
      try {
        const contents = readResource(params?.uri)
        return { jsonrpc: '2.0', id, result: { contents } }
      } catch (error) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: error.message } }
      }
    }

    case 'prompts/list':
      return { jsonrpc: '2.0', id, result: { prompts: PROMPTS } }

    case 'prompts/get': {
      try {
        const prompt = getPrompt(params?.name, params?.arguments)
        return { jsonrpc: '2.0', id, result: prompt }
      } catch (error) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: error.message } }
      }
    }

    case 'ping':
      return { jsonrpc: '2.0', id, result: {} }

    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } }
  }
}

async function handle(request) {
  const response = await dispatchRequest(request)
  if (response) send(response)
}

/** Start reading requests from stdin. */
export function serve() {
  let buffer = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      let request
      try {
        request = JSON.parse(line)
      } catch {
        replyError(null, -32700, 'parse error')
        continue
      }
      handle(request).catch((error) => {
        replyError(request?.id ?? null, -32603, error.message)
      })
    }
  })
  process.stdin.on('end', () => process.exit(0))
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url))
    const entryPath = realpathSync(path.resolve(process.argv[1]))
    return selfPath.toLowerCase() === entryPath.toLowerCase()
  } catch {
    return path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase()
  }
}

// Run when executed directly (not when imported by the DSH plugin or tests).
if (isExecutedDirectly()) serve()
