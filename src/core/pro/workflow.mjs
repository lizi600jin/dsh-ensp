/**
 * High-level eNSP Pro automation workflows.
 *
 * Mirrors the classic `dsh-ensp` workflow surface (`doctor`, `status`,
 * `deploy`, `start`, `stop`, `apply`, `query`, `wait`, `verify`, `backup`,
 * `report`, `runLab`) over eNSP Pro's REST + STOMP WebSocket API, reusing the
 * exact same VRP/bash console driver, convergence assertions, and Word `.docx`
 * delivery report generator.
 *
 * Key eNSP Pro adaptations proven against live labs:
 * - Automatic YunShan OS / device-specific interface rewriting before apply
 *   (e.g. `GigabitEthernet1/0/1` -> `GE1/0/1`), reported explicitly in results.
 * - Linux bash shell mode for `PC-CLIENT` / `PC-SERVER` / `PC-DUAL` consoles
 *   with bash error detection (`command not found`, etc.), `ifconfig eth0`
 *   parsing, and bare `ping` `-c 4` guard.
 * - Explicit reporting of unmatched/skipped config files in `configDir`.
 * - `dryRun` preview for `proDeployTopology`, in-place `sandboxId` topology
 *   replacement, and `replaced: { mode, from, to }` metadata.
 * - Concurrent per-device CLI startup with incremental `device-ready` progress.
 * - Built-in Pro verification presets (`l2-switching`, `l3-switching`,
 *   `routing-ospf`, `firewall-basic`, `connectivity-ping`) including automated
 *   PC `ifconfig` + `ping -c 4` assertions.
 * - Six-chapter `.docx` reports with Mermaid topology & auto-inferred
 *   addressing tables from live `Vlanif` / interface / PC `ifconfig` state.
 *
 * @module dsh-ensp/pro/workflow
 */

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import path from 'node:path'

import { evaluateAssertion, runAcceptance, withoutEcho } from '../acceptance.mjs'
import { twoPcLab } from '../build.mjs'
import { parseIfconfigOutput } from '../console.mjs'
import { buildDocx } from '../docx.mjs'
import { hasLabConfig, labConfigs } from '../labconfig.mjs'
import { LAB_IDS, buildScenarioTopology, hasLab, labAddressing } from '../labs.mjs'
import { SCENARIOS, SCENARIO_IDS } from '../presets.mjs'
import { pushConfigMany, queryDevice } from '../provision.mjs'
import { buildReportBlocks } from '../report.mjs'
import { readTopology } from '../topology.mjs'
import { waitForCondition } from '../workflow.mjs'

import { EnspProClient, resolveProConfig } from './client.mjs'
import {
  DEVICE_READY_STATES,
  buildDeviceInterfaces,
  classifyDeviceType,
  computeProPositions,
  diagnoseSyntaxMismatch,
  extractDeviceInterfaceNames,
  isDeviceTypeAvailable,
  normaliseBashCommand,
  resolveDeviceInterface,
  resolveProDeviceType,
  rewriteScriptInterfaces,
} from './models.mjs'

const MAX_REPORT_CONFIG_LINES = 400

/** Available built-in verification preset names for eNSP Pro labs. */
export const PRO_VERIFY_PRESETS = [
  'l2-switching',
  'l3-switching',
  'routing-ospf',
  'firewall-basic',
  'connectivity-ping',
]

function today(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

/** Build or reuse an `EnspProClient` and remember whether we own its lifecycle. */
function acquireClient(options = {}) {
  if (options.client) return { client: options.client, owned: false }
  return { client: new EnspProClient(options), owned: true }
}

/** Resolve sandbox by numeric id or name. */
async function resolveSandbox(client, { sandboxId, sandboxName } = {}) {
  if (sandboxId !== undefined && sandboxId !== null && sandboxId !== '') {
    const sb = await client.getSandbox(sandboxId)
    if (!sb) throw new Error(`eNSP Pro sandbox ${sandboxId} not found`)
    return sb
  }
  if (sandboxName) {
    const found = await client.findSandboxByName(sandboxName)
    if (!found) throw new Error(`eNSP Pro sandbox "${sandboxName}" not found`)
    return client.getSandbox(found.id)
  }
  const err = new Error(
    'sandboxId or sandboxName is required. Ask the user which sandbox to target, or run ensp_pro_status to list existing sandboxes.',
  )
  err.needsUserInput = ['sandboxId']
  throw err
}

/** Build a Mermaid diagram from an eNSP Pro sandbox snapshot. */
export function renderProSandboxMermaid(sandbox) {
  const devices = sandbox?.devices ?? []
  const links = sandbox?.links ?? []
  const byId = new Map(devices.map((d) => [d.id, d]))
  const ifById = new Map()
  for (const d of devices) {
    for (const iface of d.deviceIfs ?? []) ifById.set(iface.id, iface.name)
  }
  const lines = ['graph LR']
  for (const d of devices) {
    const typeLabel = d.deviceType?.displayName || d.deviceType?.name || ''
    lines.push(`  D${d.id}["${d.name} (${typeLabel})"]`)
  }
  for (const l of links) {
    const left = byId.get(l.leftDeviceId)
    const right = byId.get(l.rightDeviceId)
    if (!left || !right) continue
    const lp = ifById.get(l.leftIfId) || String(l.leftIfId ?? '')
    const rp = ifById.get(l.rightIfId) || String(l.rightIfId ?? '')
    lines.push(`  D${left.id} ---|"${lp} <-> ${rp}"| D${right.id}`)
  }
  return lines.join('\n')
}

/** Build a Mermaid diagram from a dry-run preview plan. */
function renderDryRunMermaid(devices, links) {
  const lines = ['graph LR']
  devices.forEach((d, idx) => {
    lines.push(`  N${idx}["${d.name} (${d.proModel})"]`)
  })
  const idxByName = new Map(devices.map((d, idx) => [d.name, idx]))
  for (const l of links) {
    const li = idxByName.get(l.a)
    const ri = idxByName.get(l.b)
    if (li === undefined || ri === undefined) continue
    lines.push(`  N${li} ---|"${l.aPort} <-> ${l.bPort}"| N${ri}`)
  }
  return lines.join('\n')
}

/**
 * Apply PC / endpoint IPv4 attributes via `updateAttrs`.
 *
 * `refreshAttrs` returns a JSON-encoded string containing `device.innerId`
 * (read-only; must be stripped to avoid error 50090016) and `basic.mac`.
 */
async function applyPcAttributes(client, deviceId, pc) {
  if (!pc || (!pc.ip && !pc.dhcp)) return { applied: false, reason: 'no pc config' }
  try {
    const current = await client.getDeviceProperties(deviceId)
    let kvMap = {}
    if (typeof current === 'string' && current.trim()) {
      try {
        kvMap = JSON.parse(current)
      } catch {
        kvMap = {}
      }
    } else if (current?.kvMap && typeof current.kvMap === 'object') {
      kvMap = { ...current.kvMap }
    } else if (current && typeof current === 'object') {
      kvMap = { ...current }
    }

    const payload = {}
    if (kvMap['basic.mac']) payload['basic.mac'] = kvMap['basic.mac']

    if (pc.dhcp) {
      payload['ipv4.type'] = 'dhcp'
    } else {
      payload['ipv4.type'] = 'static'
      payload['ipv4.config.ip'] = String(pc.ip)
      payload['ipv4.config.ipmask'] = String(pc.mask ?? '255.255.255.0')
      if (pc.gateway) payload['ipv4.config.gateway'] = String(pc.gateway)
    }

    await client.updateDeviceProperties(deviceId, payload)
    return { applied: true, kvMap: payload }
  } catch (err) {
    return { applied: false, error: err.message }
  }
}

/**
 * Preflight check against an eNSP Pro server.
 *
 * Verifies URL reachability, authentication, backend version, STOMP WebSocket
 * connectivity, available device templates (with syntax-family capabilities
 * and third-party IPS / AntiDDoS status), and any requested topology models.
 */
export async function proDoctor(options = {}) {
  const { models = [], checkStomp = true } = options
  const checks = []
  const add = (id, status, detail, fix) => checks.push(fix ? { id, status, detail, fix } : { id, status, detail })

  let cfg
  try {
    cfg = options.client ? { baseUrl: options.client.origin } : resolveProConfig(options)
    add('pro-url', 'pass', `Target eNSP Pro server: ${cfg.baseUrl}`)
  } catch (err) {
    add(
      'pro-url',
      'fail',
      err.message,
      'Ask the user for their eNSP Pro URL (e.g. https://<ip>:8443) or set ENSP_PRO_URL',
    )
    return { ok: false, failed: 1, warned: 0, needsUserInput: ['url'], checks }
  }

  const { client, owned } = acquireClient(options)
  try {
    let user
    try {
      user = await client.login()
      add(
        'pro-auth',
        'pass',
        `Authenticated as ${user?.username ?? 'admin'} (userId=${user?.userId ?? '?'}, projectId=${user?.projectId ?? '?'})`,
      )
    } catch (err) {
      add(
        'pro-auth',
        'fail',
        err.message,
        'Verify the eNSP Pro server is running and reachable; if login requires credentials, ask the user for username & password (or set ENSP_PRO_USER / ENSP_PRO_PASSWORD)',
      )
      return {
        ok: false,
        url: client.origin,
        failed: checks.filter((c) => c.status === 'fail').length,
        warned: 0,
        needsUserInput: ['username', 'password'],
        checks,
      }
    }

    let version = null
    try {
      version = await client.getVersion()
      add('pro-version', 'pass', `eNSP Pro version: ${version || 'unknown'}`)
    } catch (err) {
      add('pro-version', 'warn', `Could not read stmVersion: ${err.message}`)
    }

    let startedNum = 0
    try {
      startedNum = await client.getStartedDeviceNum()
      add('pro-started-devices', 'pass', `Currently running devices on VM: ${startedNum}`)
    } catch (err) {
      add('pro-started-devices', 'warn', `Could not read started device count: ${err.message}`)
    }

    let catalog = []
    let capabilitiesSummary = []
    try {
      catalog = await client.listDeviceTypes()
      const avail = catalog.filter(isDeviceTypeAvailable)
      const custom = avail.filter((d) => classifyDeviceType(d).isCustom)
      capabilitiesSummary = avail.map((d) => {
        const cls = classifyDeviceType(d)
        return {
          id: d.id,
          name: d.name,
          displayName: d.displayName,
          category: cls.category,
          shell: cls.shell,
          syntaxFamily: cls.syntaxFamily,
          capabilities: cls.capabilities,
          interfaceHint: cls.interfaceHint,
          isCustom: cls.isCustom,
        }
      })
      const families = capabilitiesSummary
        .map((c) => `${c.name}[${c.syntaxFamily}]`)
        .join(', ')
      add(
        'pro-catalog',
        avail.length ? 'pass' : 'fail',
        `${avail.length}/${catalog.length} device types available` +
          (custom.length ? ` (third-party: ${custom.map((d) => `${d.name}[id=${d.id}]`).join(', ')})` : '') +
          (families ? ` · families: ${families}` : ''),
        avail.length ? undefined : 'Import device images in eNSP Pro Image Management',
      )

      for (const secModel of ['IPS', 'AntiDDoS']) {
        try {
          const hit = resolveProDeviceType(secModel, catalog)
          add(
            `pro-image-${secModel.toLowerCase()}`,
            'pass',
            `${secModel} ready via ${hit.name} (id=${hit.id}, display=${hit.displayName}, cpu=${hit.startupCpu ?? '?'}, ram=${hit.startupRam ?? '?'}GB)`,
          )
        } catch (err) {
          add(
            `pro-image-${secModel.toLowerCase()}`,
            'warn',
            `${secModel} unavailable: ${err.message}`,
            'Import third-party-image.qcow2 for IPS/AntiDDoS and ensure available=1',
          )
        }
      }

      if (models.length) {
        const missing = []
        for (const m of [...new Set(models)]) {
          try {
            resolveProDeviceType(m, catalog)
          } catch (err) {
            missing.push(`${m}: ${err.message}`)
          }
        }
        add(
          'pro-topology-models',
          missing.length ? 'fail' : 'pass',
          missing.length
            ? `Unresolvable models: ${missing.join('; ')}`
            : `All ${models.length} requested topology models resolved`,
          missing.length ? 'Swap unavailable models or import their device images' : undefined,
        )
      }
    } catch (err) {
      add('pro-catalog', 'fail', `Failed to read device catalog: ${err.message}`)
    }

    if (checkStomp) {
      try {
        await client.ensureStomp({ timeoutMs: 12000 })
        add('pro-stomp', 'pass', 'STOMP-over-WebSocket console broker (/web.socket) connected')
      } catch (err) {
        add(
          'pro-stomp',
          'fail',
          `STOMP console connection failed: ${err.message}`,
          'Ensure /web.socket is reachable through port 8443',
        )
      }
    }

    const failed = checks.filter((c) => c.status === 'fail').length
    const warned = checks.filter((c) => c.status === 'warn').length
    return {
      ok: failed === 0,
      url: client.origin,
      version,
      startedDevices: startedNum,
      failed,
      warned,
      needsUserInput: [],
      capabilities: capabilitiesSummary,
      checks,
    }
  } finally {
    if (owned) client.close()
  }
}

/**
 * Inspect eNSP Pro server status, available device catalog (with syntax-family
 * capabilities), sandboxes, and optionally one sandbox in detail.
 */
export async function proStatus(options = {}) {
  const { sandboxId, sandboxName, probeConsoles = false } = options
  const { client, owned } = acquireClient(options)
  try {
    const user = await client.login()
    const [version, startedDevices, sandboxes, catalog] = await Promise.all([
      client.getVersion().catch(() => null),
      client.getStartedDeviceNum().catch(() => 0),
      client.listSandboxes({ pageSize: 50 }).catch(() => []),
      client.listDeviceTypes().catch(() => []),
    ])

    const out = {
      ok: true,
      url: client.origin,
      version,
      user: { userId: user?.userId, username: user?.username, projectId: user?.projectId },
      startedDevices,
      sandboxes: sandboxes.map((s) => ({
        id: s.id,
        name: s.name,
        status: s.status,
        usedVms: s.usedVms ?? s.devices?.length ?? 0,
      })),
      deviceTypes: catalog.map((d) => {
        const cls = classifyDeviceType(d)
        return {
          id: d.id,
          name: d.name,
          displayName: d.displayName,
          available: isDeviceTypeAvailable(d),
          category: cls.category,
          shell: cls.shell,
          syntaxFamily: cls.syntaxFamily,
          capabilities: cls.capabilities,
          interfaceHint: cls.interfaceHint,
          isCustom: cls.isCustom,
          cpu: d.startupCpu ?? null,
          ramGb: d.startupRam ?? null,
        }
      }),
    }

    if (sandboxId !== undefined || sandboxName) {
      const sb = await resolveSandbox(client, { sandboxId, sandboxName })
      const devices = []
      for (const d of sb.devices ?? []) {
        const cls = classifyDeviceType(d.deviceType ?? d)
        const state = Number(d.deviceState ?? d.status ?? 0)
        const running = DEVICE_READY_STATES.has(state)
        let consolePrompt = null
        if (probeConsoles && running && cls.hasConsole) {
          const probe = await client.waitForConsoleReady({
            sandboxId: sb.id,
            deviceId: d.id,
            label: d.name,
            auth: options.auth,
            shell: cls.shell || 'vrp',
            timeoutMs: 6000,
            intervalMs: 2000,
          })
          consolePrompt = probe.prompt
        }
        devices.push({
          id: d.id,
          name: d.name,
          model: d.deviceType?.name || d.deviceType?.displayName || '',
          displayName: d.deviceType?.displayName || '',
          category: cls.category,
          shell: cls.shell,
          syntaxFamily: cls.syntaxFamily,
          capabilities: cls.capabilities,
          isCustom: cls.isCustom,
          state,
          running,
          interfaces: (d.deviceIfs ?? []).map((i) => ({ id: i.id, name: i.name })),
          ...(probeConsoles ? { prompt: consolePrompt } : {}),
        })
      }
      const byId = new Map((sb.devices ?? []).map((d) => [d.id, d]))
      const ifById = new Map()
      for (const d of sb.devices ?? []) {
        for (const i of d.deviceIfs ?? []) ifById.set(i.id, i.name)
      }
      out.sandbox = {
        id: sb.id,
        name: sb.name,
        status: sb.status,
        devices,
        links: (sb.links ?? []).map((l) => ({
          id: l.id,
          a: byId.get(l.leftDeviceId)?.name ?? String(l.leftDeviceId),
          aPort: ifById.get(l.leftIfId) ?? String(l.leftIfId),
          b: byId.get(l.rightDeviceId)?.name ?? String(l.rightDeviceId),
          bPort: ifById.get(l.rightIfId) ?? String(l.rightIfId),
        })),
        mermaid: renderProSandboxMermaid(sb),
      }
    }

    return out
  } finally {
    if (owned) client.close()
  }
}

/**
 * Normalise a topology specification from scenario / preset / `.topo` file /
 * explicit `devices` + `links`.
 */
async function resolveTopologySpec({ scenario, preset, vlan, subnet, topologyFile, devices, links } = {}) {
  if (devices && devices.length) {
    return {
      source: 'custom',
      devices: devices.map((d) => ({
        name: d.name,
        model: d.model,
        x: d.x,
        y: d.y,
        pc: d.pc,
      })),
      links: (links ?? []).map((l) => ({
        a: l.a,
        aPort: l.aPort ?? 'auto',
        b: l.b,
        bPort: l.bPort ?? 'auto',
      })),
    }
  }

  if (topologyFile) {
    const parsed = await readTopology(path.resolve(topologyFile))
    return {
      source: 'topo-file',
      devices: parsed.devices.map((d) => ({
        name: d.name,
        model: d.model,
        x: d.x,
        y: d.y,
      })),
      links: parsed.links.map((l) => ({
        a: l.srcName,
        aPort: l.srcPort ?? 'auto',
        b: l.dstName,
        bPort: l.dstPort ?? 'auto',
      })),
    }
  }

  if (scenario) {
    if (!hasLab(scenario)) {
      throw new Error(
        `scenario "${scenario}" has no topology blueprint; ${LAB_IDS.length} of ${SCENARIO_IDS.length} have one`,
      )
    }
    const built = buildScenarioTopology(scenario)
    return {
      source: 'scenario',
      scenario,
      devices: built.devices.map((d) => ({
        name: d.name,
        model: d.model,
        x: d.x,
        y: d.y,
        pc: extractPcFromSettings(d.settings),
      })),
      links: built.links.map((l) => ({
        a: built.devices.find((d) => d.id === l.srcId)?.name,
        aPort: l.srcPort ?? 'auto',
        b: built.devices.find((d) => d.id === l.dstId)?.name,
        bPort: l.dstPort ?? 'auto',
      })),
    }
  }

  if (preset === 'two-pc') {
    const built = twoPcLab({ vlan: vlan ?? 10, subnet: subnet ?? '192.168.10' })
    const byId = new Map(built.devices.map((d) => [d.id, d]))
    return {
      source: 'preset',
      preset: 'two-pc',
      devices: built.devices.map((d) => ({
        name: d.name,
        model: d.model,
        x: d.x,
        y: d.y,
        pc: extractPcFromSettings(d.settings),
      })),
      links: built.links.map((l) => ({
        a: byId.get(l.srcId)?.name,
        aPort: l.srcPort ?? 'auto',
        b: byId.get(l.dstId)?.name,
        bPort: l.dstPort ?? 'auto',
      })),
    }
  }

  throw new Error('provide devices/links, scenario, preset ("two-pc"), or topologyFile to deploy')
}

function extractPcFromSettings(settings) {
  if (!settings) return undefined
  const get = (flag) => {
    const m = String(settings).match(new RegExp(`-${flag}\\s+(\\S+)`))
    return m ? m[1] : undefined
  }
  const dhcp = get('simpc_dhcp_state') === '1'
  const ip = get('simpc_ip')
  const mask = get('simpc_mask')
  const gateway = get('simpc_gateway')
  if (!dhcp && (!ip || ip === '0.0.0.0')) return undefined
  return { ip, mask, gateway, dhcp }
}

/**
 * Create (or update in-place) an eNSP Pro sandbox and draw the full topology
 * (devices, normalized positions, links, and PC addressing).
 *
 * - Pass `dryRun: true` to validate models, interfaces, link conflicts, and
 *   addressing against the live catalog without mutating the server.
 * - Pass `replaceExisting: true` with `sandboxId` to replace devices/links
 *   in-place while keeping the same `sandboxId`.
 * - Pass `replaceExisting: true` with `name` to delete the previous sandbox
 *   and recreate it cleanly, reporting `replaced: { mode, from, to }`.
 */
export async function proDeployTopology(options = {}) {
  const {
    name,
    sandboxId: existingSandboxId,
    replaceExisting = false,
    dryRun = false,
    scenario,
    preset,
    vlan,
    subnet,
    topologyFile,
    devices,
    links,
  } = options

  const spec = await resolveTopologySpec({ scenario, preset, vlan, subnet, topologyFile, devices, links })
  const sandboxName =
    name || (scenario ? `dsh-${scenario}` : preset ? `dsh-${preset}` : `dsh-lab-${Date.now().toString(36)}`)

  const { client, owned } = acquireClient(options)
  try {
    await client.ensureAuth()

    // Dry-run mode: validate everything against live catalog & catch port/model bugs before touching the server
    if (dryRun) {
      const catalog = await client.listDeviceTypes(existingSandboxId)
      const positions = computeProPositions(spec.devices)
      const plannedDevices = []
      const virtualByName = new Map()
      const warnings = []
      let fakeIfId = 1

      const seenNames = new Set()
      for (const d of spec.devices) {
        if (seenNames.has(d.name)) throw new Error(`duplicate device name "${d.name}"`)
        seenNames.add(d.name)
        const dt = resolveProDeviceType(d.model, catalog)
        const cls = classifyDeviceType(dt)
        const ifs = buildDeviceInterfaces(dt).map((i) => ({ ...i, id: fakeIfId++ }))
        const pos = positions.get(d.name) ?? { positionX: 0, positionY: 0 }
        const entry = {
          name: d.name,
          requestedModel: d.model,
          proModel: dt.name || dt.displayName,
          deviceTypeId: dt.id,
          category: cls.category,
          shell: cls.shell,
          syntaxFamily: cls.syntaxFamily,
          capabilities: cls.capabilities,
          interfaceHint: cls.interfaceHint,
          isCustom: cls.isCustom,
          position: pos,
          interfaces: ifs.map((i) => i.name),
          ...(d.pc ? { pc: d.pc } : {}),
        }
        if (cls.syntaxFamily === 'vrp8-dc-switch') {
          warnings.push(
            `${d.name} (${dt.name}): CloudEngine DC switch uses CE syntax (not campus 'vlan batch' / 'port link-type'); use ENSP-LSW if you need campus L2/L3 syntax.`,
          )
        }
        plannedDevices.push(entry)
        virtualByName.set(d.name, { name: d.name, deviceIfs: ifs })
      }

      const usedIfIds = new Set()
      const plannedLinks = []
      for (const l of spec.links) {
        const devA = virtualByName.get(l.a)
        const devB = virtualByName.get(l.b)
        if (!devA) throw new Error(`link references unknown device "${l.a}"`)
        if (!devB) throw new Error(`link references unknown device "${l.b}"`)
        const ifA = resolveDeviceInterface(devA, l.aPort ?? 'auto', usedIfIds)
        usedIfIds.add(ifA.id)
        const ifB = resolveDeviceInterface(devB, l.bPort ?? 'auto', usedIfIds)
        usedIfIds.add(ifB.id)
        plannedLinks.push({ a: l.a, aPort: ifA.name, b: l.b, bPort: ifB.name })
      }

      const addressing = [
        ...(scenario && hasLab(scenario) ? labAddressing(scenario) : []),
        ...spec.devices
          .filter((d) => d.pc && d.pc.ip)
          .map((d) => ({
            device: d.name,
            port: 'eth0',
            ip: `${d.pc.ip} (${d.pc.mask ?? '255.255.255.0'})`,
            note: d.pc.gateway ? `gw ${d.pc.gateway}` : 'PC static IP',
          })),
      ]

      return {
        ok: true,
        dryRun: true,
        url: client.origin,
        sandboxId: existingSandboxId ?? null,
        sandboxName,
        source: spec.source,
        devices: plannedDevices,
        links: plannedLinks,
        addressing,
        warnings,
        mermaid: renderDryRunMermaid(plannedDevices, plannedLinks),
      }
    }

    let sandboxId = existingSandboxId
    let replacedId = null
    let replaced = null

    if (sandboxId && replaceExisting) {
      // In-place topology replacement: preserve the exact sandboxId!
      const existingSb = await client.getSandbox(sandboxId)
      if (!existingSb) throw new Error(`eNSP Pro sandbox ${sandboxId} not found for in-place replace`)
      for (const link of existingSb.links ?? []) {
        if (link.id) await client.deleteLink(link.id).catch(() => {})
      }
      const existingDevIds = (existingSb.devices ?? []).map((d) => d.id).filter(Boolean)
      if (existingDevIds.length) {
        await client.stopDevices(sandboxId, existingDevIds).catch(() => {})
        await client.deleteDevices(sandboxId, existingDevIds)
      }
      replaced = { mode: 'in-place', from: Number(sandboxId), to: Number(sandboxId) }
    } else if (!sandboxId) {
      const existing = await client.findSandboxByName(sandboxName)
      if (existing) {
        if (replaceExisting) {
          await client.deleteSandboxes([existing.id])
          replacedId = existing.id
        } else {
          throw new Error(
            `sandbox "${sandboxName}" already exists (id=${existing.id}); pass replaceExisting=true (or sandboxId=${existing.id} with replaceExisting=true to replace in-place) or choose another name`,
          )
        }
      }
      const created = await client.createSandbox({ name: sandboxName })
      sandboxId = created?.id
      await client.waitForSandboxReady(sandboxId)
      if (replacedId !== null) {
        replaced = { mode: 'recreated', from: Number(replacedId), to: Number(sandboxId) }
      }
    }

    const catalog = await client.listDeviceTypes(sandboxId)
    const positions = computeProPositions(spec.devices)

    const createPayload = spec.devices.map((d) => {
      const pos = positions.get(d.name) ?? { positionX: 0, positionY: 0 }
      return {
        name: d.name,
        model: d.model,
        positionX: pos.positionX,
        positionY: pos.positionY,
      }
    })

    await client.createDevices(sandboxId, createPayload, catalog)
    const createdLinks = spec.links.length ? await client.wireLinks(sandboxId, spec.links) : []

    const finalSandbox = await client.getSandbox(sandboxId)
    const byName = new Map((finalSandbox?.devices ?? []).map((d) => [d.name, d]))

    const pcResults = []
    for (const d of spec.devices) {
      if (!d.pc) continue
      const dev = byName.get(d.name)
      if (!dev) continue
      const r = await applyPcAttributes(client, dev.id, d.pc)
      pcResults.push({ device: d.name, ...r })
    }

    return {
      ok: true,
      dryRun: false,
      url: client.origin,
      sandboxId,
      sandboxName: finalSandbox?.name ?? sandboxName,
      replacedId,
      replaced,
      source: spec.source,
      devices: (finalSandbox?.devices ?? []).map((d) => {
        const cls = classifyDeviceType(d.deviceType ?? d)
        return {
          id: d.id,
          name: d.name,
          requestedModel: spec.devices.find((x) => x.name === d.name)?.model ?? '',
          proModel: d.deviceType?.name || d.deviceType?.displayName || '',
          deviceTypeId: d.deviceType?.id ?? d.deviceTypeId ?? null,
          category: cls.category,
          shell: cls.shell,
          syntaxFamily: cls.syntaxFamily,
          capabilities: cls.capabilities,
          isCustom: cls.isCustom,
          interfaces: (d.deviceIfs ?? []).map((i) => i.name),
        }
      }),
      links: createdLinks,
      pcConfigs: pcResults,
      mermaid: renderProSandboxMermaid(finalSandbox),
    }
  } finally {
    if (owned) client.close()
  }
}

/**
 * Boot devices in an eNSP Pro sandbox, wait for VM/Container ready, and
 * concurrently poll every console-capable device until VRP/bash presents a
 * prompt, emitting incremental `device-ready` progress events as each finishes.
 */
export async function proStartDevices(options = {}) {
  const {
    sandboxId,
    sandboxName,
    devices: filterDevices,
    waitForCli = true,
    perDeviceTimeoutMs = 240000,
    vmTimeoutMs = 180000,
    batchSize = 2,
    auth,
    onProgress,
  } = options

  const { client, owned } = acquireClient(options)
  try {
    const sb = await resolveSandbox(client, { sandboxId, sandboxName })
    const wanted = filterDevices?.length ? new Set(filterDevices) : null
    const targets = (sb.devices ?? []).filter((d) => !wanted || wanted.has(d.name))
    if (!targets.length) throw new Error(`no matching devices to start in sandbox ${sb.id}`)

    const toStart = targets.filter((d) => !DEVICE_READY_STATES.has(Number(d.deviceState ?? d.status ?? 0)))
    const heavy = toStart.filter((d) => classifyDeviceType(d.deviceType ?? d).isHeavyQemu)
    const light = toStart.filter((d) => !classifyDeviceType(d.deviceType ?? d).isHeavyQemu)

    if (light.length) {
      await client.startDevices(
        sb.id,
        light.map((d) => d.id),
      )
    }

    const step = Math.max(1, Number(batchSize) || 2)
    for (let i = 0; i < heavy.length; i += step) {
      const slice = heavy.slice(i, i + step)
      await client.startDevices(
        sb.id,
        slice.map((d) => d.id),
      )
      if (i + step < heavy.length) {
        await client.waitForDevicesRunning(
          sb.id,
          slice.map((d) => d.id),
          { timeoutMs: vmTimeoutMs, onProgress },
        )
      }
    }

    const vmWait = await client.waitForDevicesRunning(
      sb.id,
      targets.map((d) => d.id),
      { timeoutMs: vmTimeoutMs, onProgress },
    )
    if (!vmWait.ok) {
      return {
        ok: false,
        allReady: false,
        sandboxId: sb.id,
        sandboxName: sb.name,
        ready: targets.length - (vmWait.notReady?.length ?? 0),
        total: targets.length,
        error: `devices did not reach running state: ${(vmWait.notReady ?? []).join(', ')}`,
        devices: targets.map((d) => ({
          id: d.id,
          name: d.name,
          model: d.deviceType?.name ?? '',
          ready: false,
          prompt: null,
          waitedMs: vmWait.waitedMs,
        })),
      }
    }

    let deviceResults
    if (waitForCli) {
      // Poll all device consoles concurrently and emit `device-ready` incrementally
      deviceResults = await Promise.all(
        targets.map(async (d) => {
          const cls = classifyDeviceType(d.deviceType ?? d)
          if (!cls.hasConsole) {
            const entry = {
              id: d.id,
              name: d.name,
              model: d.deviceType?.name ?? '',
              shell: cls.shell,
              hasConsole: false,
              ready: true,
              prompt: null,
              waitedMs: vmWait.waitedMs,
            }
            onProgress?.({ phase: 'device-ready', ...entry })
            return entry
          }
          onProgress?.({ phase: 'cli-wait', device: d.name, deviceId: d.id, shell: cls.shell })
          const r = await client.waitForConsoleReady({
            sandboxId: sb.id,
            deviceId: d.id,
            label: d.name,
            auth,
            shell: cls.shell || 'vrp',
            timeoutMs: perDeviceTimeoutMs,
          })
          const entry = {
            id: d.id,
            name: d.name,
            model: d.deviceType?.name ?? '',
            shell: r.shell ?? cls.shell,
            hasConsole: true,
            ready: r.ready,
            prompt: r.prompt,
            waitedMs: vmWait.waitedMs + r.waitedMs,
            error: r.error,
          }
          onProgress?.({ phase: 'device-ready', ...entry })
          return entry
        }),
      )
    } else {
      deviceResults = targets.map((d) => {
        const cls = classifyDeviceType(d.deviceType ?? d)
        const entry = {
          id: d.id,
          name: d.name,
          model: d.deviceType?.name ?? '',
          shell: cls.shell,
          hasConsole: cls.hasConsole,
          ready: true,
          prompt: null,
          waitedMs: vmWait.waitedMs,
        }
        onProgress?.({ phase: 'device-ready', ...entry })
        return entry
      })
    }

    const readyCount = deviceResults.filter((d) => d.ready).length
    return {
      ok: readyCount === deviceResults.length,
      allReady: readyCount === deviceResults.length,
      sandboxId: sb.id,
      sandboxName: sb.name,
      ready: readyCount,
      total: deviceResults.length,
      devices: deviceResults,
    }
  } finally {
    if (owned) client.close()
  }
}

/** Stop all or selected devices in an eNSP Pro sandbox. */
export async function proStopDevices(options = {}) {
  const { sandboxId, sandboxName, devices: filterDevices } = options
  const { client, owned } = acquireClient(options)
  try {
    const sb = await resolveSandbox(client, { sandboxId, sandboxName })
    const wanted = filterDevices?.length ? new Set(filterDevices) : null
    const targets = (sb.devices ?? []).filter((d) => !wanted || wanted.has(d.name))
    if (!targets.length) {
      return { ok: true, sandboxId: sb.id, sandboxName: sb.name, stopped: 0, devices: [] }
    }
    await client.stopDevices(
      sb.id,
      targets.map((d) => d.id),
    )
    return {
      ok: true,
      sandboxId: sb.id,
      sandboxName: sb.name,
      stopped: targets.length,
      devices: targets.map((d) => ({ id: d.id, name: d.name })),
    }
  } finally {
    if (owned) client.close()
  }
}

/** Build a device-aware console query function for a sandbox (VRP + Linux bash PCs). */
function makeProQuery(client, sandbox, { auth } = {}) {
  const byId = new Map((sandbox.devices ?? []).map((d) => [Number(d.id), d]))
  const byName = new Map((sandbox.devices ?? []).map((d) => [d.name, d]))

  return async ({ port, device, command, timeoutMs = 25000 }) => {
    const dev = byId.get(Number(port)) ?? (device ? byName.get(device) : null)
    if (!dev) {
      return {
        ok: false,
        output: '',
        error: `device not found in sandbox ${sandbox.id} (port=${port}, device=${device})`,
        shell: 'vrp',
      }
    }
    const cls = classifyDeviceType(dev.deviceType ?? dev)
    const shell = cls.shell || 'vrp'
    let effectiveCmd = command
    let rewriteNote = null
    if (shell === 'bash') {
      const guarded = normaliseBashCommand(command)
      effectiveCmd = guarded.command
      rewriteNote = guarded.note
    }

    const r = await queryDevice({
      port: dev.id,
      device: dev.name,
      command: effectiveCmd,
      timeoutMs,
      openSession: () =>
        client.openConsole({ sandboxId: sandbox.id, deviceId: dev.id, label: dev.name, auth, shell }),
    })

    const hint = !r.ok ? diagnoseSyntaxMismatch(dev.deviceType, effectiveCmd, r.output) : null
    const parsedIp = shell === 'bash' && /\bifconfig\b/i.test(effectiveCmd) ? parseIfconfigOutput(r.output) : undefined
    return {
      ...r,
      shell: r.shell ?? shell,
      ...(rewriteNote ? { rewrite: rewriteNote } : {}),
      ...(hint ? { hint } : {}),
      ...(parsedIp ? { parsedIp } : {}),
    }
  }
}

/**
 * Probe the live device to discover its real accepted interface names
 * (e.g. YunShan OS `GE1/0/1` vs classic VRP `GigabitEthernet1/0/1`).
 */
async function discoverLiveInterfaceNames(query, dev) {
  const cls = classifyDeviceType(dev.deviceType ?? dev)
  if (cls.shell !== 'vrp') return { interfaces: [], osHint: cls.syntaxFamily }

  const fallback = (dev.deviceIfs ?? []).map((i) => i.name).filter(Boolean)
  try {
    const r = await query({
      port: dev.id,
      device: dev.name,
      command: 'display current-configuration | include interface',
      timeoutMs: 15000,
    })
    let discovered = r?.ok ? extractDeviceInterfaceNames(r.output) : []
    if (!discovered.length) {
      const r2 = await query({
        port: dev.id,
        device: dev.name,
        command: 'display ip interface brief',
        timeoutMs: 15000,
      })
      if (r2?.ok) discovered = extractDeviceInterfaceNames(r2.output)
    }
    const osHint =
      cls.syntaxFamily === 'yunshan-campus-switch' || cls.syntaxFamily === 'yunshan-firewall'
        ? 'YunShan OS'
        : dev.deviceType?.name || 'eNSP Pro'
    return { interfaces: discovered.length ? discovered : fallback, osHint }
  } catch {
    return { interfaces: fallback, osHint: dev.deviceType?.name || 'eNSP Pro' }
  }
}

/**
 * Push configuration scripts to one or more devices in an eNSP Pro sandbox.
 *
 * - Discovers each VRP device's real interface names before pushing and
 *   automatically rewrites mismatched full/short interface names (reporting
 *   every rewrite explicitly in `rewrites`).
 * - Never silently ignores unmatched `<device>.cfg` files in `configDir`:
 *   returns `skipped`, `unconfiguredDevices`, and `warnings`.
 * - Diagnoses syntax-family mismatches (such as campus commands on `ENSP-CE`).
 */
export async function proApplyConfigs(options = {}) {
  const {
    sandboxId,
    sandboxName,
    configs,
    configDir,
    scenario,
    usePresetConfig = false,
    save = false,
    autoCommit = true,
    normaliseInterfaces = true,
    strict = false,
    concurrency = 3,
    commandTimeoutMs = 20000,
    auth,
    onProgress,
  } = options

  const { client, owned } = acquireClient(options)
  try {
    const sb = await resolveSandbox(client, { sandboxId, sandboxName })
    const byName = new Map((sb.devices ?? []).map((d) => [d.name, d]))
    const byLowerName = new Map((sb.devices ?? []).map((d) => [d.name.toLowerCase(), d.name]))
    const targets = []
    const skipped = []
    const warnings = []

    const addTarget = (deviceName, script) => {
      const dev = byName.get(deviceName)
      if (!dev) throw new Error(`device "${deviceName}" not found in sandbox ${sb.id}`)
      const cls = classifyDeviceType(dev.deviceType ?? dev)
      const existing = targets.find((t) => t.device === deviceName)
      if (existing) {
        existing.script = existing.script.trimEnd() + '\n' + script
      } else {
        targets.push({
          device: dev.name,
          deviceObj: dev,
          port: dev.id,
          script: String(script ?? ''),
          openSession: () =>
            client.openConsole({
              sandboxId: sb.id,
              deviceId: dev.id,
              label: dev.name,
              auth,
              shell: cls.shell || 'vrp',
            }),
        })
      }
    }

    if (usePresetConfig && scenario && hasLabConfig(scenario)) {
      for (const entry of labConfigs(scenario)) {
        if (byName.has(entry.device)) addTarget(entry.device, entry.script)
      }
    }

    if (configDir) {
      const dir = path.resolve(configDir)
      const files = (await readdir(dir)).filter((f) => /\.(cfg|txt)$/i.test(f))
      for (const file of files) {
        const devName = file.replace(/\.(cfg|txt)$/i, '')
        if (!byName.has(devName)) {
          const near = byLowerName.get(devName.toLowerCase())
          const reason = near
            ? `case mismatch with sandbox device "${near}"`
            : `no device named "${devName}" in sandbox ${sb.id}`
          skipped.push({ file, device: devName, reason, suggestion: near ?? null })
          warnings.push(`skipped config file "${file}": ${reason}`)
          continue
        }
        const script = await readFile(path.join(dir, file), 'utf8')
        addTarget(devName, script)
      }
    }

    if (Array.isArray(configs)) {
      for (const entry of configs) {
        if (!entry?.device) throw new Error('each entry in configs array must include device and script')
        addTarget(entry.device, entry.script ?? '')
      }
    } else if (configs && typeof configs === 'object') {
      for (const [devName, script] of Object.entries(configs)) {
        addTarget(devName, script)
      }
    }

    if (!targets.length) {
      const skippedHint = skipped.length
        ? ` Unmatched config files: ${skipped.map((s) => `${s.file} (${s.reason})`).join('; ')}.`
        : ''
      throw new Error(
        `no configuration targets resolved (sandbox devices: ${[...byName.keys()].join(', ') || '(none)'}).${skippedHint}`,
      )
    }

    // Track VRP devices in the sandbox that received no config in this call
    const targetNames = new Set(targets.map((t) => t.device))
    const unconfiguredDevices = (sb.devices ?? [])
      .filter((d) => classifyDeviceType(d.deviceType ?? d).shell === 'vrp' && !targetNames.has(d.name))
      .map((d) => d.name)

    // Discover real interface names per VRP device and rewrite mismatched names
    const query = makeProQuery(client, sb, { auth })
    const rewritesByDevice = new Map()
    const allRewrites = []

    if (normaliseInterfaces) {
      for (const t of targets) {
        const cls = classifyDeviceType(t.deviceObj.deviceType ?? t.deviceObj)
        if (cls.shell !== 'vrp') continue
        const { interfaces, osHint } = await discoverLiveInterfaceNames(query, t.deviceObj)
        const { script: normScript, rewrites } = rewriteScriptInterfaces(t.script, interfaces, { osHint })
        if (rewrites.length) {
          t.script = normScript
          rewritesByDevice.set(t.device, rewrites)
          for (const rw of rewrites) {
            allRewrites.push({ device: t.device, ...rw })
          }
        }
      }
    }

    const results = await pushConfigMany({
      targets: targets.map(({ deviceObj: _ignore, ...rest }) => rest),
      concurrency,
      save: Boolean(save),
      autoCommit,
      commandTimeoutMs,
      onProgress,
    })

    const enriched = results.map((r) => {
      const devObj = byName.get(r.device)
      const hint = !r.ok
        ? diagnoseSyntaxMismatch(devObj?.deviceType, r.failedAt?.command, r.failedAt?.output)
        : null
      const failedAt = r.failedAt ? { ...r.failedAt, ...(hint ? { hint } : {}) } : null
      const devRewrites = (rewritesByDevice.get(r.device) ?? []).map((w) => w.note)
      return {
        device: r.device,
        ok: r.ok,
        applied: r.applied,
        total: r.total,
        saved: Boolean(r.saved),
        durationMs: r.durationMs,
        rewrites: devRewrites,
        failedAt,
      }
    })

    const configured = enriched.filter((r) => r.ok).length
    const strictBlocked = strict && skipped.length > 0
    return {
      ok: configured === enriched.length && !strictBlocked,
      sandboxId: sb.id,
      sandboxName: sb.name,
      configured,
      total: enriched.length,
      sandboxVrpDevices: (sb.devices ?? []).filter((d) => classifyDeviceType(d.deviceType ?? d).shell === 'vrp').length,
      skipped,
      unconfiguredDevices,
      rewrites: allRewrites.map((w) => `${w.device} line ${w.line}: ${w.note}`),
      warnings,
      results: enriched,
    }
  } finally {
    if (owned) client.close()
  }
}

/** Execute one read-only CLI command on a device (VRP or Linux bash PC) in an eNSP Pro sandbox. */
export async function proQueryDevice(options = {}) {
  const { sandboxId, sandboxName, device, command, timeoutMs = 25000, auth } = options
  if (!device) throw new Error('device name is required')
  if (!command) throw new Error('command is required')

  const { client, owned } = acquireClient(options)
  try {
    const sb = await resolveSandbox(client, { sandboxId, sandboxName })
    const dev = (sb.devices ?? []).find((d) => d.name === device)
    if (!dev) throw new Error(`device "${device}" not found in sandbox ${sb.id}`)
    const query = makeProQuery(client, sb, { auth })
    const r = await query({ port: dev.id, device: dev.name, command, timeoutMs })
    return {
      ok: r.ok,
      sandboxId: sb.id,
      device: dev.name,
      command,
      shell: r.shell,
      output: r.output,
      error: r.error,
      ...(r.rewrite ? { rewrite: r.rewrite } : {}),
      ...(r.hint ? { hint: r.hint } : {}),
      ...(r.parsedIp ? { parsedIp: r.parsedIp } : {}),
    }
  } finally {
    if (owned) client.close()
  }
}

/** Poll a device in an eNSP Pro sandbox until a convergence preset or assertion passes. */
export async function proWaitForCondition(options = {}) {
  const { sandboxId, sandboxName, device, auth, ...rest } = options
  if (!device) throw new Error('device name is required')

  const { client, owned } = acquireClient(options)
  try {
    const sb = await resolveSandbox(client, { sandboxId, sandboxName })
    const dev = (sb.devices ?? []).find((d) => d.name === device)
    if (!dev) throw new Error(`device "${device}" not found in sandbox ${sb.id}`)
    const query = makeProQuery(client, sb, { auth })
    const r = await waitForCondition({ ...rest, port: dev.id, query })
    return { ...r, sandboxId: sb.id, device: dev.name }
  } finally {
    if (owned) client.close()
  }
}

/**
 * Build device-type-aware acceptance checks for a Pro verification preset
 * (`l2-switching`, `l3-switching`, `routing-ospf`, `firewall-basic`,
 * `connectivity-ping`).
 */
export async function buildProVerifyPresetChecks({ preset, sandbox, query, timeoutMs = 20000 }) {
  if (!PRO_VERIFY_PRESETS.includes(preset)) {
    throw new Error(`unknown Pro verify preset "${preset}"; available: ${PRO_VERIFY_PRESETS.join(', ')}`)
  }
  const devices = sandbox?.devices ?? []
  const switches = devices.filter((d) => classifyDeviceType(d.deviceType ?? d).category === 'switch')
  const routers = devices.filter((d) => classifyDeviceType(d.deviceType ?? d).category === 'router')
  const firewalls = devices.filter((d) => classifyDeviceType(d.deviceType ?? d).category === 'firewall')
  const pcs = devices.filter((d) => classifyDeviceType(d.deviceType ?? d).shell === 'bash')

  const checks = []

  if (preset === 'l2-switching' || preset === 'l3-switching') {
    for (const sw of switches) {
      checks.push({
        id: `${sw.name}-vlan-configured`,
        device: sw.name,
        command: 'display vlan',
        matches: 'The total number of vlans is\\s*:\\s*(?:[2-9]|\\d{2,})|^\\s*(?!1\\s)\\d+\\s+common',
      })
      checks.push({
        id: `${sw.name}-port-vlan`,
        device: sw.name,
        command: 'display port vlan',
        matches: '(?:access\\s+(?!1\\b)\\d+|(?:trunk|hybrid)\\s+\\d+\\s+[^\\n]*\\b(?:[2-9]|\\d{2,})\\b)',
      })
    }
  }

  if (preset === 'l3-switching') {
    // Identify L3 gateway switch(es) carrying Vlanif interfaces rather than assuming devices[0]
    let l3Hosts = []
    if (switches.length > 1 && query) {
      for (const sw of switches) {
        const res = await query({ port: sw.id, device: sw.name, command: 'display ip interface brief', timeoutMs })
        if (res?.ok && /\bVlanif\d+/i.test(res.output || '')) l3Hosts.push(sw)
      }
    }
    if (!l3Hosts.length) {
      const preferred =
        switches.find((sw) => /(?:^|[-_])(core|l3|agg|dist|gw)/i.test(sw.name)) ?? switches[0] ?? routers[0]
      if (preferred) l3Hosts = [preferred]
    }
    for (const l3Host of l3Hosts) {
      checks.push({
        id: `${l3Host.name}-vlanif-up`,
        device: l3Host.name,
        command: 'display ip interface brief',
        matches: 'Vlanif\\d+\\s+\\d+\\.\\d+\\.\\d+\\.\\d+.*\\bup\\b',
      })
    }
  }

  if (preset === 'routing-ospf') {
    const ospfDevs = routers.length ? routers : switches
    for (const r of ospfDevs.slice(0, 2)) {
      checks.push({
        id: `${r.name}-ospf-full`,
        device: r.name,
        command: 'display ospf peer brief',
        contains: 'Full',
      })
      checks.push({
        id: `${r.name}-ospf-route`,
        device: r.name,
        command: 'display ip routing-table protocol ospf',
        minLines: 2,
      })
    }
  }

  if (preset === 'firewall-basic') {
    for (const fw of firewalls) {
      checks.push({
        id: `${fw.name}-if-ip`,
        device: fw.name,
        command: 'display ip interface brief',
        matches: '\\d+\\.\\d+\\.\\d+\\.\\d+/\\d+',
      })
      checks.push({
        id: `${fw.name}-zone-trust`,
        device: fw.name,
        command: 'display zone trust',
        matches: '(?:GE|GigabitEthernet)\\d+/\\d+/\\d+',
      })
    }
  }

  // PC address & cross-PC connectivity checks
  if (pcs.length && ['l2-switching', 'l3-switching', 'routing-ospf', 'connectivity-ping'].includes(preset)) {
    const pcIps = []
    for (const pc of pcs) {
      checks.push({
        id: `${pc.name}-ipv4`,
        device: pc.name,
        command: 'ifconfig eth0',
        matches: '(?:IPv4\\s+address[.\\s:]+|inet\\s+(?:addr:)?)\\d{1,3}(?:\\.\\d{1,3}){3}',
      })
      if (query) {
        const res = await query({ port: pc.id, device: pc.name, command: 'ifconfig eth0', timeoutMs })
        const parsed = parseIfconfigOutput(res?.output || '')
        if (parsed.ip) pcIps.push({ name: pc.name, ip: parsed.ip, gateway: parsed.gateway })
      }
    }

    if (pcIps.length >= 2 && ['l3-switching', 'routing-ospf', 'connectivity-ping'].includes(preset)) {
      const src = pcIps[0]
      for (const dst of pcIps.slice(1)) {
        checks.push({
          id: `${src.name}-ping-${dst.name}`,
          device: src.name,
          command: `ping -c 4 ${dst.ip}`,
          matches: '(?:0%\\s+packet loss|[1-9]\\d*\\s+packets\\s+received|bytes from)',
        })
      }
    } else if (pcIps.length === 1 && pcIps[0].gateway && preset !== 'l2-switching') {
      checks.push({
        id: `${pcIps[0].name}-ping-gw`,
        device: pcIps[0].name,
        command: `ping -c 4 ${pcIps[0].gateway}`,
        matches: '(?:0%\\s+packet loss|[1-9]\\d*\\s+packets\\s+received|bytes from)',
      })
    }
  }

  if (!checks.length) {
    throw new Error(`preset "${preset}" found no matching devices in sandbox ${sandbox?.id}`)
  }
  return checks
}

/**
 * Run scenario, preset (`l2-switching`, `l3-switching`, `routing-ospf`,
 * `firewall-basic`, `connectivity-ping`), or custom convergence-aware
 * acceptance checks against a running eNSP Pro sandbox.
 */
export async function proVerifyLab(options = {}) {
  const {
    sandboxId,
    sandboxName,
    scenario,
    preset,
    checks,
    timeoutMs = 25000,
    waitMs = 60000,
    intervalMs = 3000,
    auth,
    onProgress,
  } = options

  const { client, owned } = acquireClient(options)
  try {
    const sb = await resolveSandbox(client, { sandboxId, sandboxName })
    const ports = new Map()
    for (const d of sb.devices ?? []) {
      if (classifyDeviceType(d.deviceType ?? d).hasConsole) {
        ports.set(d.name, Number(d.id))
      }
    }
    const query = makeProQuery(client, sb, { auth })

    let effectiveChecks = Array.isArray(checks) ? [...checks] : []
    if (preset) {
      const presetChecks = await buildProVerifyPresetChecks({
        preset,
        sandbox: sb,
        query,
        timeoutMs,
      })
      effectiveChecks = [...presetChecks, ...effectiveChecks]
    }

    const report = await runAcceptance({
      id: scenario,
      checks: effectiveChecks.length ? effectiveChecks : undefined,
      ports,
      query,
      timeoutMs,
      waitMs,
      intervalMs,
      onProgress,
    })
    return {
      ...report,
      ...(preset ? { preset } : {}),
      sandboxId: sb.id,
      sandboxName: sb.name,
      verified: report.ok !== null,
    }
  } finally {
    if (owned) client.close()
  }
}

/** Back up live running configurations from VRP devices (and `ifconfig` from Linux PCs) in a sandbox. */
export async function proBackupConfigs(options = {}) {
  const { sandboxId, sandboxName, outDir, devices: filterDevices, includePc = false, timeoutMs = 30000, auth } = options
  const { client, owned } = acquireClient(options)
  try {
    const sb = await resolveSandbox(client, { sandboxId, sandboxName })
    const wanted = filterDevices?.length ? new Set(filterDevices) : null
    const targets = (sb.devices ?? []).filter((d) => {
      const cls = classifyDeviceType(d.deviceType ?? d)
      if (!cls.hasConsole) return false
      if (!includePc && cls.shell === 'bash') return false
      return !wanted || wanted.has(d.name)
    })
    const query = makeProQuery(client, sb, { auth })
    const resolvedOut = outDir ? path.resolve(outDir) : null
    if (resolvedOut) await mkdir(resolvedOut, { recursive: true })

    const configs = []
    for (const d of targets) {
      const cls = classifyDeviceType(d.deviceType ?? d)
      const cmd = cls.shell === 'bash' ? 'ifconfig eth0' : 'display current-configuration'
      const res = await query({ port: d.id, device: d.name, command: cmd, timeoutMs })
      if (!res?.ok) {
        configs.push({
          device: d.name,
          deviceId: d.id,
          ok: false,
          lines: 0,
          file: null,
          config: '',
          error: res?.error || 'console did not answer',
        })
        continue
      }
      const cleaned = withoutEcho(res.output || '', cmd).trim()
      let written = null
      if (resolvedOut) {
        written = path.join(resolvedOut, `${d.name}.cfg`)
        await writeFile(written, cleaned + '\n', 'utf8')
      }
      configs.push({
        device: d.name,
        deviceId: d.id,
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
      sandboxId: sb.id,
      sandboxName: sb.name,
      outDir: resolvedOut,
      captured,
      failed,
      total: configs.length,
      configs,
    }
  } finally {
    if (owned) client.close()
  }
}

/**
 * Infer an addressing table from live VRP (`display ip interface brief`) and
 * PC (`ifconfig eth0` / `refreshAttrs`) state for the Word delivery report.
 */
async function inferLiveAddressing(client, sandbox, query, timeoutMs = 20000) {
  const rows = []
  for (const d of sandbox?.devices ?? []) {
    const cls = classifyDeviceType(d.deviceType ?? d)
    if (cls.shell === 'vrp') {
      const res = await query({ port: d.id, device: d.name, command: 'display ip interface brief', timeoutMs })
      if (!res?.ok || !res.output) continue
      for (const rawLine of res.output.replace(/\r\n?/g, '\n').split('\n')) {
        const m = /^\s*(\S+)\s+(\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?)\s+(\S+)\s+(\S+)/.exec(rawLine)
        if (!m) continue
        const [, iface, ip, phys, proto] = m
        if (/^MEth/i.test(iface) && ip.startsWith('192.168.0.')) continue
        rows.push({
          device: d.name,
          port: iface,
          ip,
          note: `${phys}/${proto}`,
        })
      }
    } else if (cls.shell === 'bash') {
      const res = await query({ port: d.id, device: d.name, command: 'ifconfig eth0', timeoutMs })
      let parsed = res?.ok ? parseIfconfigOutput(res.output) : { ip: null, mask: null, gateway: null }
      if (!parsed.ip) {
        try {
          const raw = await client.getDeviceProperties(d.id)
          const obj = typeof raw === 'string' ? JSON.parse(raw) : raw
          if (obj?.['ipv4.config.ip']) {
            parsed = {
              ip: obj['ipv4.config.ip'],
              mask: obj['ipv4.config.ipmask'] ?? null,
              gateway: obj['ipv4.config.gateway'] ?? null,
            }
          }
        } catch {
          /* ignore */
        }
      }
      if (parsed.ip) {
        rows.push({
          device: d.name,
          port: 'eth0',
          ip: parsed.mask ? `${parsed.ip} / ${parsed.mask}` : parsed.ip,
          note: parsed.gateway ? `网关 ${parsed.gateway}` : 'PC 主机地址',
        })
      }
    }
  }
  return rows
}

/**
 * Generate a 6-chapter Word (`.docx`) delivery report from a live eNSP Pro
 * sandbox, reusing `src/core/docx.mjs` and `src/core/report.mjs`.
 *
 * Includes the Mermaid topology diagram in Chapter 2 and auto-infers the
 * addressing table from live `Vlanif`/interface and PC `ifconfig` state.
 */
export async function proWriteReport(options = {}) {
  const {
    sandboxId,
    sandboxName,
    scenario,
    preset,
    checks: customChecks,
    title,
    goal,
    out,
    timeoutMs = 25000,
    waitMs = 60000,
    intervalMs = 3000,
    auth,
    onProgress,
  } = options

  const { client, owned } = acquireClient(options)
  try {
    const sb = await resolveSandbox(client, { sandboxId, sandboxName })
    const meta = scenario && SCENARIOS[scenario] ? SCENARIOS[scenario] : null

    const byId = new Map((sb.devices ?? []).map((d) => [d.id, d]))
    const ifById = new Map()
    for (const d of sb.devices ?? []) {
      for (const i of d.deviceIfs ?? []) ifById.set(i.id, i.name)
    }

    const devices = (sb.devices ?? []).map((d) => ({
      name: d.name,
      model: d.deviceType?.name || d.deviceType?.displayName || 'Unknown',
      comPort: classifyDeviceType(d.deviceType ?? d).hasConsole ? d.id : null,
    }))
    const links = (sb.links ?? []).map((l) => ({
      a: byId.get(l.leftDeviceId)?.name ?? String(l.leftDeviceId),
      aPort: ifById.get(l.leftIfId) ?? String(l.leftIfId),
      b: byId.get(l.rightDeviceId)?.name ?? String(l.rightDeviceId),
      bPort: ifById.get(l.rightIfId) ?? String(l.rightIfId),
      media: 'Ethernet',
    }))

    const query = makeProQuery(client, sb, { auth })

    // Collect running configs (VRP `display current-configuration`, Linux PC `ifconfig eth0`)
    const configs = []
    for (const d of sb.devices ?? []) {
      const cls = classifyDeviceType(d.deviceType ?? d)
      if (!cls.hasConsole) {
        configs.push({ device: d.name, text: '', note: '无控制台，未读取配置' })
        continue
      }
      const cmd = cls.shell === 'bash' ? 'ifconfig eth0' : 'display current-configuration'
      const res = await query({ port: d.id, device: d.name, command: cmd, timeoutMs })
      const output = withoutEcho(res?.output || '', cmd).trim()
      if (!res?.ok || !output) {
        configs.push({
          device: d.name,
          text: '',
          note: res?.ok === false ? `读取失败：${res.error || '控制台无响应'}` : '设备无配置',
        })
        continue
      }
      const lines = output.split('\n')
      configs.push({
        device: d.name,
        text: lines.slice(0, MAX_REPORT_CONFIG_LINES).join('\n'),
        note: lines.length > MAX_REPORT_CONFIG_LINES ? `配置超过 ${MAX_REPORT_CONFIG_LINES} 行，已截断` : '',
      })
    }

    // Addressing table: scenario blueprint if available, otherwise auto-inferred from live devices & PCs
    const blueprintAddr = scenario && hasLab(scenario) ? labAddressing(scenario) : []
    const addressing = blueprintAddr.length ? blueprintAddr : await inferLiveAddressing(client, sb, query, timeoutMs)

    // Collect acceptance verification outputs
    const ports = new Map()
    for (const d of sb.devices ?? []) {
      if (classifyDeviceType(d.deviceType ?? d).hasConsole) ports.set(d.name, Number(d.id))
    }
    const byPortName = new Map([...ports.entries()].map(([n, p]) => [p, n]))
    const captured = new Map()
    const recordingQuery = async (args) => {
      const res = await query(args)
      const devName = byPortName.get(Number(args.port)) ?? String(args.port)
      captured.set(`${devName}|${args.command}`, res?.output || '')
      return res
    }

    let verdict = { ok: null, passed: 0, failed: 0, unverified: 0, total: 0 }
    let checkRows = []
    let sourceKind = 'custom'

    let effectiveChecks = Array.isArray(customChecks) ? [...customChecks] : []
    if (preset) {
      const presetChecks = await buildProVerifyPresetChecks({ preset, sandbox: sb, query, timeoutMs })
      effectiveChecks = [...presetChecks, ...effectiveChecks]
    }

    if (scenario || effectiveChecks.length) {
      const rep = await runAcceptance({
        id: scenario,
        checks: effectiveChecks.length ? effectiveChecks : undefined,
        ports,
        query: recordingQuery,
        timeoutMs,
        waitMs,
        intervalMs,
        onProgress,
      })
      verdict = { ok: rep.ok, passed: rep.passed, failed: rep.failed, unverified: rep.unverified, total: rep.total }
      sourceKind = rep.source
      checkRows = rep.results.map((r) => ({
        id: r.id,
        on: r.device,
        command: r.command,
        pass: r.pass,
        asserted: r.asserted,
        why: r.why,
        waitedMs: r.waitedMs || 0,
        output: captured.get(`${r.device}|${r.command}`) ?? '',
      }))
    } else {
      const smokeChecks = (sb.devices ?? [])
        .filter((d) => classifyDeviceType(d.deviceType ?? d).hasConsole)
        .map((d, i) => ({
          id: `check-${i + 1}`,
          device: d.name,
          command: classifyDeviceType(d.deviceType ?? d).shell === 'bash' ? 'ifconfig eth0' : 'display version',
          minLines: 2,
        }))
      if (smokeChecks.length) {
        const rep = await runAcceptance({
          checks: smokeChecks,
          ports,
          query: recordingQuery,
          timeoutMs,
          waitMs: Math.min(waitMs, 15000),
          intervalMs,
          onProgress,
        })
        verdict = { ok: rep.ok, passed: rep.passed, failed: rep.failed, unverified: rep.unverified, total: rep.total }
        sourceKind = 'custom'
        checkRows = rep.results.map((r) => ({
          id: r.id,
          on: r.device,
          command: r.command,
          pass: r.pass,
          asserted: r.asserted,
          why: r.why,
          waitedMs: r.waitedMs || 0,
          output: captured.get(`${r.device}|${r.command}`) ?? '',
        }))
      }
    }

    const reportId = scenario || sb.name || `pro-sandbox-${sb.id}`
    const outPath = path.resolve(out || `${reportId.replace(/[^\w.-]+/g, '_')}-report.docx`)
    const verifyFlag = preset ? ` --preset ${preset}` : scenario ? ` --scenario ${scenario}` : ''
    const evidence = {
      id: reportId,
      title: title || meta?.title || `${sb.name} (eNSP Pro)`,
      titleEn: meta?.titleEn || reportId,
      level: meta?.level || 'custom (eNSP Pro)',
      source: meta?.source || `eNSP Pro (${client.origin})`,
      goal: goal || meta?.goal || `在 eNSP Pro 沙箱 ${sb.name}（ID=${sb.id}）中完成拓扑部署、配置下发与自动验收`,
      steps: meta?.steps || [],
      pitfalls: meta?.pitfalls || [],
      devices,
      links,
      mermaid: renderProSandboxMermaid(sb),
      addressing,
      configs,
      verdict,
      checks: checkRows,
      sourceKind,
      reproSteps: [
        `查看沙箱状态：\`ensp pro status --sandbox ${sb.id}\``,
        `启动设备：\`ensp pro start --sandbox ${sb.id}\``,
        `按第三章的配置原文下发配置：\`ensp pro apply --sandbox ${sb.id} --config-dir <configs>\``,
        `运行自动验收：\`ensp pro verify --sandbox ${sb.id}${verifyFlag}\``,
        `生成交付报告：\`ensp pro report --sandbox ${sb.id}${verifyFlag} --out ${path.basename(outPath)}\``,
      ],
      topologyPath: `ensp-pro://${sb.name}#${sb.id}`,
      generatedAt: today(),
    }

    const blocks = buildReportBlocks(evidence)
    const buffer = buildDocx(blocks)
    await mkdir(path.dirname(outPath), { recursive: true })
    writeFileSync(outPath, buffer)

    return {
      ok: true,
      path: outPath,
      bytes: buffer.length,
      sandboxId: sb.id,
      sandboxName: sb.name,
      verdict: evidence.verdict,
      evidence,
    }
  } finally {
    if (owned) client.close()
  }
}

/**
 * Full end-to-end automated eNSP Pro lab workflow in one call:
 *   doctor -> deploy -> start -> apply -> verify -> backup -> report
 */
export async function proRunLab(options = {}) {
  const {
    name,
    sandboxId: initialSandboxId,
    sandboxName,
    replaceExisting = false,
    scenario,
    preset,
    verifyPreset,
    vlan,
    subnet,
    topologyFile,
    devices,
    links,
    configs,
    configDir,
    usePresetConfig = false,
    checks,
    save = false,
    autoCommit = true,
    normaliseInterfaces = true,
    backupDir,
    reportOut,
    reportTitle,
    reportGoal,
    skipDoctor = false,
    skipDeploy = false,
    skipStart = false,
    skipVerify = false,
    stopAfter = false,
    perDeviceTimeoutMs = 240000,
    vmTimeoutMs = 180000,
    verifyWaitMs = 60000,
    concurrency = 3,
    batchSize = 2,
    auth,
    onProgress,
  } = options

  const { client, owned } = acquireClient(options)
  const phases = {}
  let sandboxId = initialSandboxId ?? null
  let resolvedSandboxName = sandboxName ?? name ?? null

  const fail = (failedPhase, error) => ({
    ok: false,
    failedPhase,
    error: typeof error === 'string' ? error : error?.message || String(error),
    url: client.origin,
    sandboxId,
    sandboxName: resolvedSandboxName,
    phases,
  })

  try {
    if (!skipDoctor) {
      const requestedModels = Array.isArray(devices) ? devices.map((d) => d.model).filter(Boolean) : []
      const doc = await proDoctor({ client, models: requestedModels, checkStomp: true })
      phases.doctor = doc
      if (!doc.ok) {
        const msg = doc.checks
          .filter((c) => c.status === 'fail')
          .map((c) => `${c.id}: ${c.detail}${c.fix ? ` (${c.fix})` : ''}`)
          .join('; ')
        return fail('doctor', `eNSP Pro preflight failed: ${msg}`)
      }
    }

    if (!skipDeploy && (!initialSandboxId || replaceExisting)) {
      try {
        const dep = await proDeployTopology({
          client,
          name: resolvedSandboxName,
          sandboxId: initialSandboxId,
          replaceExisting,
          scenario,
          preset,
          vlan,
          subnet,
          topologyFile,
          devices,
          links,
        })
        sandboxId = dep.sandboxId
        resolvedSandboxName = dep.sandboxName
        phases.deploy = dep
      } catch (err) {
        return fail('deploy', err)
      }
    } else {
      try {
        const sb = await resolveSandbox(client, { sandboxId, sandboxName: resolvedSandboxName })
        sandboxId = sb.id
        resolvedSandboxName = sb.name
        phases.deploy = {
          ok: true,
          action: 'reused',
          sandboxId: sb.id,
          sandboxName: sb.name,
          devices: (sb.devices ?? []).map((d) => ({ id: d.id, name: d.name, proModel: d.deviceType?.name ?? '' })),
        }
      } catch (err) {
        return fail('deploy', err)
      }
    }

    if (!skipStart) {
      try {
        const started = await proStartDevices({
          client,
          sandboxId,
          waitForCli: true,
          perDeviceTimeoutMs,
          vmTimeoutMs,
          batchSize,
          auth,
          onProgress,
        })
        phases.start = started
        if (!started.allReady) {
          const down = (started.devices ?? []).filter((d) => !d.ready).map((d) => d.name)
          return fail('start', started.error || `devices did not become ready: ${down.join(', ')}`)
        }
      } catch (err) {
        return fail('start', err)
      }
    }

    const hasConfigs =
      Boolean(configDir) ||
      (usePresetConfig && scenario && hasLabConfig(scenario)) ||
      (Array.isArray(configs) && configs.length > 0) ||
      (configs && typeof configs === 'object' && !Array.isArray(configs) && Object.keys(configs).length > 0)

    if (hasConfigs) {
      try {
        const applied = await proApplyConfigs({
          client,
          sandboxId,
          configs,
          configDir,
          scenario,
          usePresetConfig,
          save,
          autoCommit,
          normaliseInterfaces,
          concurrency,
          auth,
          onProgress,
        })
        phases.apply = applied
        if (!applied.ok) {
          const bad = applied.results
            .filter((r) => !r.ok)
            .map(
              (r) =>
                `${r.device} (line ${r.failedAt?.line}: ${r.failedAt?.error}${r.failedAt?.hint ? ` — ${r.failedAt.hint}` : ''})`,
            )
          return fail('apply', `configuration failed on: ${bad.join('; ')}`)
        }
      } catch (err) {
        return fail('apply', err)
      }
    }

    if (!skipVerify && (scenario || verifyPreset || (checks && checks.length))) {
      try {
        const verified = await proVerifyLab({
          client,
          sandboxId,
          scenario,
          preset: verifyPreset,
          checks,
          waitMs: verifyWaitMs,
          auth,
          onProgress,
        })
        phases.verify = verified
        if (verified.ok === false) {
          return fail('verify', `${verified.failed}/${verified.total} acceptance checks failed`)
        }
      } catch (err) {
        return fail('verify', err)
      }
    }

    if (backupDir) {
      try {
        phases.backup = await proBackupConfigs({ client, sandboxId, outDir: backupDir, auth })
      } catch (err) {
        return fail('backup', err)
      }
    }

    if (reportOut) {
      try {
        const rep = await proWriteReport({
          client,
          sandboxId,
          scenario,
          preset: verifyPreset,
          checks,
          title: reportTitle,
          goal: reportGoal,
          out: reportOut,
          waitMs: verifyWaitMs,
          auth,
          onProgress,
        })
        phases.report = {
          path: rep.path,
          bytes: rep.bytes,
          verdict: rep.verdict,
        }
      } catch (err) {
        return fail('report', err)
      }
    }

    if (stopAfter) {
      phases.stop = await proStopDevices({ client, sandboxId })
    }

    return {
      ok: true,
      failedPhase: null,
      url: client.origin,
      sandboxId,
      sandboxName: resolvedSandboxName,
      phases,
    }
  } finally {
    if (owned) client.close()
  }
}

export { evaluateAssertion }
