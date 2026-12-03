/**
 * High-level lab workflows: inspect, backup, convergence waiting, and
 * end-to-end lab orchestration.
 *
 * These build directly on the lower-level core primitives (`topology`, `build`,
 * `launcher`, `provision`, `acceptance`, `doctor`, `report`) so CLI, MCP,
 * Antigravity, Codex and DSH all share the exact same automation behaviour.
 *
 * @module dsh-ensp/workflow
 */

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { evaluateAssertion, runAcceptance, withoutEcho } from './acceptance.mjs'
import { autoLayout, buildTopology, twoPcLab } from './build.mjs'
import { checkTopologySupport } from './compat.mjs'
import { doctor, modelsOf } from './doctor.mjs'
import { hasLabConfig, labConfigs } from './labconfig.mjs'
import { LAB_IDS, buildScenarioTopology, hasLab, labAddressing, labDevices } from './labs.mjs'
import { enspPid, launchEnsp, locateWindow, startAllDevices } from './launcher.mjs'
import { describePorts } from './models.mjs'
import { SCENARIO_IDS } from './presets.mjs'
import { pushConfigMany, queryDevice } from './provision.mjs'
import { writeReport } from './report.mjs'
import { readTopology, renderTopologyMermaid, summarise, writeTopology } from './topology.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const VRP_REJECT_RE =
  /(^|\n)\s*(?:Error:|Unrecognized command|Incomplete command|Wrong parameter|Too many parameters|Ambiguous command)/i

/**
 * Inspect an existing `.topo` file without launching eNSP.
 *
 * Returns devices (with models, console ports and valid VRP port ranges),
 * links with resolved VRP interface names on both ends, local image support,
 * and a Mermaid diagram.
 *
 * @param {string} file - path to a `.topo` file
 * @param {{root?: string}} [options]
 */
export async function inspectTopology(file, options = {}) {
  const target = path.resolve(file)
  const topo = await readTopology(target)
  const summary = summarise(topo)
  const support = checkTopologySupport(topo, options)
  return {
    path: target,
    version: topo.version,
    ...summary,
    deviceList: topo.devices.map((d) => ({
      name: d.name,
      model: d.model,
      comPort: d.comPort,
      x: d.x,
      y: d.y,
      ports: describePorts(d.model),
    })),
    linkList: topo.links.map((l) => ({
      a: l.srcName,
      aPort: l.srcPort,
      b: l.dstName,
      bPort: l.dstPort,
      media: l.media,
    })),
    supported: support.ok,
    unsupportedDevices: support.ok ? [] : support.blocked,
    mermaid: renderTopologyMermaid(topo),
  }
}

/**
 * Export the running configuration (`display current-configuration`) from every
 * console-enabled device in a topology, optionally saving `<device>.cfg` files.
 *
 * @param {object} options
 * @param {string} options.topology
 * @param {string} [options.outDir]
 * @param {string[]} [options.devices] - optional subset of device names
 * @param {number} [options.timeoutMs=30000]
 * @param {Function} [options.query] - injectable console query (for tests)
 */
export async function backupConfigs({
  topology,
  outDir,
  devices: filterDevices,
  timeoutMs = 30000,
  query = queryDevice,
} = {}) {
  if (!topology) throw new Error('topology is required')
  const topoPath = path.resolve(topology)
  const topo = await readTopology(topoPath)
  const wanted = filterDevices?.length ? new Set(filterDevices) : null
  const targets = topo.devices.filter((d) => d.comPort && (!wanted || wanted.has(d.name)))

  const resolvedOut = outDir ? path.resolve(outDir) : null
  if (resolvedOut) await mkdir(resolvedOut, { recursive: true })

  const configs = []
  for (const d of targets) {
    const res = await query({ port: d.comPort, command: 'display current-configuration', timeoutMs })
    if (!res?.ok) {
      configs.push({
        device: d.name,
        port: d.comPort,
        ok: false,
        lines: 0,
        file: null,
        config: '',
        error: res?.error || 'console did not answer',
      })
      continue
    }
    const cleaned = withoutEcho(res.output || '', 'display current-configuration').trim()
    let written = null
    if (resolvedOut) {
      written = path.join(resolvedOut, `${d.name}.cfg`)
      await writeFile(written, cleaned + '\n', 'utf8')
    }
    configs.push({
      device: d.name,
      port: d.comPort,
      ok: true,
      lines: cleaned ? cleaned.split('\n').length : 0,
      file: written,
      config: cleaned,
      error: null,
    })
  }

  const captured = configs.filter((c) => c.ok).length
  const failed = configs.length - captured
  return {
    ok: failed === 0 && configs.length > 0,
    topology: topoPath,
    outDir: resolvedOut,
    captured,
    failed,
    total: configs.length,
    configs,
  }
}

/** Built-in convergence presets for {@link waitForCondition}. */
export const WAIT_PRESETS = {
  'ospf-full': (target) => ({
    command: 'display ospf peer brief',
    expect: target
      ? { matches: new RegExp(`\\b${escapeRegExp(target)}\\b.*\\bFull\\b|\\bFull\\b.*\\b${escapeRegExp(target)}\\b`, 'm') }
      : { matches: /\bFull\b/ },
  }),
  'ospf-route': (target) => ({
    command: 'display ip routing-table protocol ospf',
    expect: target ? { contains: target } : { minLines: 2 },
  }),
  'bgp-established': (target) => ({
    command: 'display bgp peer',
    expect: target
      ? { matches: new RegExp(`\\b${escapeRegExp(target)}\\b[\\s\\S]*?\\bEstablished\\b`, 'm') }
      : { contains: 'Established' },
  }),
  'isis-up': (target) => ({
    command: 'display isis peer',
    expect: target
      ? { matches: new RegExp(`${escapeRegExp(target)}.*\\bUp\\b|\\bUp\\b.*${escapeRegExp(target)}`, 'm') }
      : { matches: /\bUp\b/ },
  }),
  'vrrp-master': () => ({
    command: 'display vrrp',
    expect: { contains: 'Master' },
  }),
  ping: (target) => {
    if (!target) throw new Error('wait preset "ping" requires target (an IP address to ping)')
    return {
      command: `ping -c 3 ${target}`,
      expect: { matches: /(?:0\.00%\s+packet loss|[1-9]\d*\s+packet\(s\)\s+received)/i },
    }
  },
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Poll a device console until a protocol preset or custom output assertion
 * succeeds, or time runs out.
 *
 * Unlike a blind sleep, this stops immediately when the state converges or when
 * VRP rejects the command syntax.
 *
 * @param {object} options
 * @param {number} options.port
 * @param {string} [options.preset] - one of `ospf-full`, `ospf-route`, `bgp-established`, `isis-up`, `vrrp-master`, `ping`
 * @param {string} [options.target] - optional peer ID / prefix / IP for presets
 * @param {string} [options.command] - explicit VRP command (overrides preset command)
 * @param {string} [options.contains]
 * @param {string} [options.notContains]
 * @param {string|RegExp} [options.matches]
 * @param {number} [options.minLines]
 * @param {number} [options.timeoutMs=90000]
 * @param {number} [options.intervalMs=3000]
 * @param {number} [options.probeTimeoutMs=20000]
 * @param {Function} [options.query]
 */
export async function waitForCondition({
  port,
  preset,
  target,
  command,
  contains,
  notContains,
  matches,
  minLines,
  timeoutMs = 90000,
  intervalMs = 3000,
  probeTimeoutMs = 20000,
  query = queryDevice,
} = {}) {
  if (!port) throw new Error('port is required')
  let resolvedCommand = command
  let expect = {}
  if (preset) {
    const builder = WAIT_PRESETS[preset]
    if (!builder) {
      throw new Error(`unknown wait preset "${preset}"; available: ${Object.keys(WAIT_PRESETS).join(', ')}`)
    }
    const built = builder(target)
    resolvedCommand = resolvedCommand || built.command
    expect = { ...built.expect }
  }
  if (!resolvedCommand) throw new Error('either preset or command is required')
  if (contains !== undefined) expect.contains = contains
  if (notContains !== undefined) expect.notContains = notContains
  if (matches !== undefined) expect.matches = matches
  if (minLines !== undefined) expect.minLines = minLines

  const started = Date.now()
  let attempts = 0
  let lastOutput = ''
  let lastWhy = ''
  let lastError = null

  while (attempts === 0 || Date.now() - started < timeoutMs) {
    attempts += 1
    const r = await query({ port, command: resolvedCommand, timeoutMs: probeTimeoutMs })
    if (!r?.ok) {
      lastError = r?.error || 'console unreachable'
      lastWhy = `console unreachable: ${lastError}`
    } else {
      lastError = null
      lastOutput = r.output || ''
      if (VRP_REJECT_RE.test(lastOutput)) {
        return {
          ok: false,
          converged: false,
          command: resolvedCommand,
          attempts,
          waitedMs: Date.now() - started,
          why: 'VRP rejected the command',
          output: lastOutput.trim().slice(0, 1200),
          error: 'VRP rejected the command',
        }
      }
      const verdict = evaluateAssertion(lastOutput, expect, resolvedCommand)
      if (verdict.pass === true || verdict.pass === null) {
        return {
          ok: true,
          converged: true,
          command: resolvedCommand,
          attempts,
          waitedMs: Date.now() - started,
          why: verdict.why,
          output: withoutEcho(lastOutput, resolvedCommand).trim().slice(0, 1200),
          error: null,
        }
      }
      lastWhy = verdict.why
    }

    const remaining = timeoutMs - (Date.now() - started)
    if (remaining <= 0) break
    await sleep(Math.min(intervalMs, remaining))
  }

  return {
    ok: false,
    converged: false,
    command: resolvedCommand,
    attempts,
    waitedMs: Date.now() - started,
    why: lastWhy || 'timed out before condition was met',
    output: withoutEcho(lastOutput, resolvedCommand).trim().slice(0, 1200),
    error: lastError,
  }
}

/**
 * Run an end-to-end eNSP lab workflow in a single coordinated call:
 *   doctor -> topology build/inspect -> open -> start -> apply -> verify -> report
 *
 * Stops at the first failing stage and reports the exact phase and diagnostics
 * so an agent or user can fix that stage and resume (`skipStart: true`, etc.).
 *
 * @param {object} options
 * @param {string} options.topology - `.topo` path to write (when building) or read
 * @param {string} [options.scenario] - built-in scenario id
 * @param {string} [options.preset] - e.g. `"two-pc"`
 * @param {number} [options.vlan]
 * @param {string} [options.subnet]
 * @param {Array<object>} [options.devices] - custom topology devices
 * @param {Array<object>} [options.links] - custom topology links
 * @param {Record<string, string>} [options.configs] - inline map `{ R1: 'system-view\n...' }`
 * @param {string} [options.configDir] - directory containing `<device>.cfg` files
 * @param {boolean} [options.usePresetConfig=false] - push the scenario's baseline addressing configs
 * @param {Array<object>} [options.checks] - optional custom verification checks
 * @param {boolean} [options.save=false] - save config on each device
 * @param {string} [options.reportOut] - if set, write a `.docx` delivery report
 * @param {boolean} [options.keepWindow=false]
 * @param {boolean} [options.skipDoctor=false]
 * @param {boolean} [options.skipStart=false] - assume devices are already booted
 * @param {boolean} [options.skipVerify=false]
 * @param {number} [options.perDeviceTimeoutMs=240000]
 * @param {number} [options.verifyWaitMs=60000]
 * @param {number} [options.concurrency=3]
 * @param {object} [options.deps] - injectable dependencies for deterministic tests
 */
export async function runLabWorkflow(options = {}) {
  const {
    topology,
    scenario,
    preset,
    vlan,
    subnet,
    devices,
    links,
    configs,
    configDir,
    usePresetConfig = false,
    checks,
    save = false,
    reportOut,
    keepWindow = false,
    skipDoctor = false,
    skipStart = false,
    skipVerify = false,
    perDeviceTimeoutMs = 240000,
    verifyWaitMs = 60000,
    concurrency = 3,
    deps = {},
  } = options

  if (!topology) throw new Error('topology path is required')
  const topoPath = path.resolve(topology)

  const fn = {
    doctor: deps.doctor ?? doctor,
    launchEnsp: deps.launchEnsp ?? launchEnsp,
    startAllDevices: deps.startAllDevices ?? startAllDevices,
    pushConfigMany: deps.pushConfigMany ?? pushConfigMany,
    runAcceptance: deps.runAcceptance ?? runAcceptance,
    writeReport: deps.writeReport ?? writeReport,
    checkTopologySupport: deps.checkTopologySupport ?? checkTopologySupport,
    enspPid: deps.enspPid ?? enspPid,
    locateWindow: deps.locateWindow ?? locateWindow,
  }

  const phases = {}
  const fail = (failedPhase, error) => ({
    ok: false,
    failedPhase,
    error: typeof error === 'string' ? error : error?.message || String(error),
    topology: topoPath,
    phases,
  })

  // Phase 1: Build or read topology
  let topo
  try {
    if (options.build === true || (!options.useExistingTopology && (preset || devices || links || (scenario && !(await fileExists(topoPath)))))) {
      if (scenario && !devices && !links && !preset) {
        if (!hasLab(scenario)) {
          return fail(
            'topology',
            `scenario "${scenario}" has no topology blueprint; ${LAB_IDS.length} of ${SCENARIO_IDS.length} have one`,
          )
        }
        topo = buildScenarioTopology(scenario)
      } else if (preset === 'two-pc') {
        topo = twoPcLab({ vlan: vlan ?? 10, subnet: subnet ?? '192.168.10' })
      } else {
        const b = buildTopology()
        for (const d of devices ?? []) b.add(d.name, d.model, { x: d.x, y: d.y, pc: d.pc })
        for (const l of links ?? []) b.link(l.a, l.aPort, l.b, l.bPort)
        topo = autoLayout(b.finish())
      }
      await writeTopology(topoPath, topo)
      const support = fn.checkTopologySupport(topo)
      phases.topology = {
        action: 'built',
        path: topoPath,
        ...summarise(topo),
        ...(scenario && hasLab(scenario) ? { scenario, addressing: labAddressing(scenario), deviceSpecs: labDevices(scenario) } : {}),
        ...(support.ok ? {} : { unsupportedDevices: support.blocked }),
      }
    } else {
      topo = await readTopology(topoPath)
      const support = fn.checkTopologySupport(topo)
      phases.topology = {
        action: 'loaded',
        path: topoPath,
        ...summarise(topo),
        ...(support.ok ? {} : { unsupportedDevices: support.blocked }),
      }
    }
  } catch (error) {
    return fail('topology', error)
  }

  // Phase 2: Pre-flight doctor check
  if (!skipDoctor) {
    const doc = fn.doctor({ models: modelsOf(topo), deep: false })
    phases.doctor = {
      ok: doc.ok,
      failed: doc.failed,
      warned: doc.warned,
      checks: doc.checks,
    }
    if (!doc.ok) {
      const fixes = doc.checks
        .filter((c) => c.status === 'fail')
        .map((c) => `${c.id}: ${c.detail}${c.fix ? ` (${c.fix})` : ''}`)
        .join('; ')
      return fail('doctor', `environment preflight failed: ${fixes}`)
    }
  }

  // Phase 3: Open & Start devices
  if (!skipStart) {
    let hwnd
    try {
      const launched = await fn.launchEnsp({ topology: topoPath })
      hwnd = launched.hwnd
      phases.open = { pid: launched.pid, hwnd: launched.hwnd, reused: Boolean(launched.reused) }
    } catch (error) {
      return fail('open', error)
    }

    try {
      const started = await fn.startAllDevices({
        devices: topo.devices,
        hwnd,
        perDeviceTimeoutMs,
        minimise: !keepWindow,
      })
      phases.start = {
        allReady: started.allReady,
        ready: started.ready,
        total: started.total,
        devices: started.devices.map((d) => ({
          name: d.name,
          port: d.port,
          ready: d.ready,
          prompt: d.prompt,
          waitedMs: d.waitedMs,
        })),
      }
      if (!started.allReady) {
        const down = started.devices.filter((d) => !d.ready).map((d) => d.name)
        return fail('start', `devices did not become ready: ${down.join(', ')}`)
      }
    } catch (error) {
      return fail('start', error)
    }
  }

  // Phase 4: Push configuration
  const consoles = new Map(topo.devices.filter((d) => d.comPort).map((d) => [d.name, d.comPort]))
  const targets = []

  if (usePresetConfig && scenario && hasLabConfig(scenario)) {
    for (const entry of labConfigs(scenario)) {
      const port = consoles.get(entry.device)
      if (port) targets.push({ device: entry.device, port, script: entry.script })
    }
  }

  if (configDir) {
    const dir = path.resolve(configDir)
    const files = (await readdir(dir)).filter((f) => /\.(cfg|txt)$/i.test(f))
    for (const file of files) {
      const device = file.replace(/\.(cfg|txt)$/i, '')
      const port = consoles.get(device)
      if (!port) continue
      const script = await readFile(path.join(dir, file), 'utf8')
      mergeTarget(targets, { device, port, script })
    }
  }

  if (Array.isArray(configs)) {
    for (const entry of configs) {
      if (!entry?.device) return fail('apply', 'each entry in configs array must include device and script')
      const port = consoles.get(entry.device)
      if (!port) return fail('apply', `no console port in topology for device "${entry.device}"`)
      mergeTarget(targets, { device: entry.device, port, script: String(entry.script ?? '') })
    }
  } else if (configs && typeof configs === 'object') {
    for (const [device, script] of Object.entries(configs)) {
      const port = consoles.get(device)
      if (!port) return fail('apply', `no console port in topology for device "${device}"`)
      mergeTarget(targets, { device, port, script: String(script) })
    }
  }

  if (targets.length) {
    const results = await fn.pushConfigMany({
      targets,
      concurrency,
      save: Boolean(save),
    })
    const okCount = results.filter((r) => r.ok).length
    phases.apply = {
      ok: okCount === results.length,
      configured: okCount,
      total: results.length,
      results: results.map((r) => ({
        device: r.device,
        ok: r.ok,
        applied: r.applied,
        total: r.total,
        saved: Boolean(r.saved),
        failedAt: r.failedAt,
      })),
    }
    if (okCount !== results.length) {
      const bad = results.filter((r) => !r.ok).map((r) => `${r.device} (line ${r.failedAt?.line}: ${r.failedAt?.error})`)
      return fail('apply', `configuration failed on: ${bad.join('; ')}`)
    }
  }

  // Phase 5: Acceptance verification
  if (!skipVerify && (scenario || (checks && checks.length))) {
    try {
      const report = await fn.runAcceptance({
        id: scenario,
        checks,
        topology: topoPath,
        waitMs: verifyWaitMs,
      })
      phases.verify = {
        ok: report.ok,
        verified: report.ok !== null,
        source: report.source,
        passed: report.passed,
        failed: report.failed,
        unverified: report.unverified,
        total: report.total,
        results: report.results.map((r) => ({
          id: r.id,
          device: r.device,
          command: r.command,
          pass: r.pass,
          why: r.why,
          waitedMs: r.waitedMs,
        })),
      }
      if (report.ok === false) {
        return fail('verify', `${report.failed}/${report.total} acceptance checks failed`)
      }
    } catch (error) {
      return fail('verify', error)
    }
  }

  // Phase 6: Optional Word report
  if (reportOut) {
    if (!scenario) {
      return fail('report', 'reportOut requires scenario id')
    }
    try {
      const rep = await fn.writeReport({
        id: scenario,
        topology: topoPath,
        out: path.resolve(reportOut),
        waitMs: verifyWaitMs,
      })
      phases.report = {
        path: rep.path,
        bytes: rep.bytes,
        verdict: rep.evidence.verdict,
      }
    } catch (error) {
      return fail('report', error)
    }
  }

  return {
    ok: true,
    failedPhase: null,
    topology: topoPath,
    phases,
  }
}

function mergeTarget(targets, next) {
  const existing = targets.find((t) => t.device === next.device)
  if (existing) {
    existing.script = existing.script.trimEnd() + '\n' + next.script
  } else {
    targets.push(next)
  }
}

async function fileExists(file) {
  try {
    await readFile(file)
    return true
  } catch {
    return false
  }
}
