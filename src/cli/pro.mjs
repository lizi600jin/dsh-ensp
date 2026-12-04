/**
 * `ensp pro` subcommand handler for Huawei eNSP Pro automation.
 *
 * Usage:
 *   ensp pro doctor   [--url URL] [--models M1,M2] [--json]
 *   ensp pro status   [--url URL] [--sandbox ID | --name NAME] [--probe] [--json]
 *   ensp pro devices  [--url URL] [--json]
 *   ensp pro sandboxes [--url URL] [--json]
 *   ensp pro deploy   [--url URL] [--name NAME] [--scenario ID | --preset two-pc | --topology FILE | --spec FILE] [--replace] [--json]
 *   ensp pro start    [--url URL] (--sandbox ID | --name NAME) [--device NAME] [--no-wait] [--timeout MS] [--json]
 *   ensp pro stop     [--url URL] (--sandbox ID | --name NAME) [--device NAME] [--json]
 *   ensp pro apply    [--url URL] (--sandbox ID | --name NAME) <config-dir> [--save] [--device NAME] [--json]
 *   ensp pro query    [--url URL] (--sandbox ID | --name NAME) --device NAME --command CMD [--json]
 *   ensp pro wait     [--url URL] (--sandbox ID | --name NAME) --device NAME [--preset NAME | --command CMD] [--json]
 *   ensp pro verify   [--url URL] (--sandbox ID | --name NAME) [<scenario-id>] [--checks FILE] [--wait MS] [--json]
 *   ensp pro backup   [--url URL] (--sandbox ID | --name NAME) [--out DIR] [--device NAME] [--json]
 *   ensp pro report   [--url URL] (--sandbox ID | --name NAME) [<scenario-id>] [--out FILE] [--title TEXT] [--json]
 *   ensp pro delete   [--url URL] (--sandbox ID | --name NAME) [--json]
 *   ensp pro run      [--url URL] [--spec FILE | --scenario ID | --preset two-pc] [--name NAME] [--replace] [--config-dir DIR] [--save] [--backup DIR] [--report FILE] [--json]
 *
 * @module dsh-ensp/cli/pro
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { formatAcceptance } from '../core/acceptance.mjs'
import {
  EnspProClient,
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

const C = {
  dim: (s) => `\u001b[2m${s}\u001b[0m`,
  green: (s) => `\u001b[32m${s}\u001b[0m`,
  red: (s) => `\u001b[31m${s}\u001b[0m`,
  yellow: (s) => `\u001b[33m${s}\u001b[0m`,
  bold: (s) => `\u001b[1m${s}\u001b[0m`,
}

const PRO_HELP = `
${C.bold('ensp pro')} — automate Huawei eNSP Pro labs over REST + STOMP WebSocket

${C.bold('USAGE')}
  ensp pro doctor    [--url URL] [--models AR,IPS,AntiDDoS] [--json]
  ensp pro status    [--url URL] [--sandbox ID | --name NAME] [--probe] [--json]
  ensp pro devices   [--url URL] [--json]
  ensp pro sandboxes [--url URL] [--json]
  ensp pro deploy    [--url URL] [--name NAME] [--scenario ID | --preset two-pc | --topology FILE | --spec FILE] [--replace] [--dry-run] [--json]
  ensp pro start     [--url URL] (--sandbox ID | --name NAME) [--device NAME] [--no-wait] [--timeout MS] [--json]
  ensp pro stop      [--url URL] (--sandbox ID | --name NAME) [--device NAME] [--json]
  ensp pro apply     [--url URL] (--sandbox ID | --name NAME) <config-dir> [--save] [--no-normalise] [--strict] [--device NAME] [--json]
  ensp pro query     [--url URL] (--sandbox ID | --name NAME) --device NAME --command CMD [--json]
  ensp pro wait      [--url URL] (--sandbox ID | --name NAME) --device NAME [--preset NAME | --command CMD] [--target VAL] [--json]
  ensp pro verify    [--url URL] (--sandbox ID | --name NAME) [<scenario-id>] [--preset l3-switching] [--checks FILE] [--wait MS] [--json]
  ensp pro backup    [--url URL] (--sandbox ID | --name NAME) [--out DIR] [--device NAME] [--json]
  ensp pro report    [--url URL] (--sandbox ID | --name NAME) [<scenario-id>] [--preset l3-switching] [--out FILE] [--title TEXT] [--json]
  ensp pro delete    [--url URL] (--sandbox ID | --name NAME) [--json]
  ensp pro run       [--url URL] [--spec FILE | --scenario ID | --preset two-pc] [--verify-preset l3-switching] [--name NAME] [--replace] [--config-dir DIR] [--save] [--backup DIR] [--report FILE] [--json]

${C.bold('CONNECTION OPTIONS')}
  --url URL          eNSP Pro base URL (defaults to ENSP_PRO_URL)
  --user NAME        Optional username (defaults to ENSP_PRO_USER; offline VMs are passwordless)
  --password PASS    Optional password (defaults to ENSP_PRO_PASSWORD)
  --strict-tls       Enforce TLS certificate validation (default allows self-signed VM certs)
  --cli-user NAME    Optional device CLI username (USG / IPS / AntiDDoS)
  --cli-pass PASS    Optional device CLI password
`

function connOpts(flags) {
  const opts = {}
  if (flags.url) opts.url = String(flags.url)
  if (flags.user) opts.username = String(flags.user)
  if (flags.password) opts.password = String(flags.password)
  if (flags['strict-tls']) opts.insecure = false
  if (flags['cli-user'] || flags['cli-pass']) {
    opts.auth = {
      ...(flags['cli-user'] ? { username: String(flags['cli-user']) } : {}),
      ...(flags['cli-pass'] ? { password: String(flags['cli-pass']) } : {}),
    }
  }
  return opts
}

function sandboxSelector(flags) {
  return {
    ...(flags.sandbox !== undefined ? { sandboxId: Number(flags.sandbox) } : {}),
    ...(flags.name ? { sandboxName: String(flags.name) } : {}),
  }
}

async function readJsonFile(file) {
  return JSON.parse(await readFile(path.resolve(String(file)), 'utf8'))
}

export async function cmdPro({ positional, flags }) {
  const sub = (positional[0] ?? '').toLowerCase()
  const rest = positional.slice(1)
  if (!sub || sub === 'help' || flags.help) {
    console.log(PRO_HELP)
    return sub === 'help' || flags.help ? 0 : 2
  }

  const conn = connOpts(flags)

  if (sub === 'doctor') {
    const models = flags.models ? String(flags.models).split(',').map((s) => s.trim()).filter(Boolean) : []
    const res = await proDoctor({ ...conn, models, checkStomp: !flags['no-stomp'] })
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2))
      return res.ok ? 0 : 1
    }
    console.log(`${C.bold('eNSP Pro doctor')} ${res.url || ''} ${res.version ? C.dim(`(${res.version})`) : ''}`)
    for (const c of res.checks) {
      const tag = c.status === 'pass' ? C.green('[ok  ]') : c.status === 'warn' ? C.yellow('[warn]') : C.red('[FAIL]')
      console.log(`  ${tag} ${c.id}: ${c.detail}`)
      if (c.fix) console.log(`         ${C.dim('fix:')} ${c.fix}`)
    }
    return res.ok ? 0 : 1
  }

  if (sub === 'status' || sub === 'devices' || sub === 'sandboxes') {
    const res = await proStatus({
      ...conn,
      ...sandboxSelector(flags),
      probeConsoles: Boolean(flags.probe),
    })
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2))
      return 0
    }
    console.log(`${C.bold('eNSP Pro')} ${res.url} ${C.dim(`(${res.version || 'unknown'})`)} · running: ${res.startedDevices}`)
    if (sub === 'sandboxes' || sub === 'status') {
      console.log(`\n${C.bold('Sandboxes')} (${res.sandboxes.length}):`)
      for (const s of res.sandboxes) {
        console.log(`  #${String(s.id).padEnd(4)} ${s.name.padEnd(28)} status=${s.status} vms=${s.usedVms}`)
      }
    }
    if (sub === 'devices' || sub === 'status') {
      console.log(`\n${C.bold('Device Catalog')} (${res.deviceTypes.filter((d) => d.available).length}/${res.deviceTypes.length} available):`)
      for (const d of res.deviceTypes) {
        const tag = d.available ? C.green('[ok]') : C.dim('[--]')
        const custom = d.isCustom ? C.yellow(' [third-party]') : ''
        const fam = d.syntaxFamily ? C.dim(` [${d.syntaxFamily}]`) : ''
        console.log(`  ${tag} id=${String(d.id).padEnd(4)} ${String(d.name).padEnd(14)} (${d.displayName})${fam}${custom}`)
      }
    }
    if (res.sandbox) {
      console.log(`\n${C.bold(`Sandbox #${res.sandbox.id} (${res.sandbox.name})`)}:`)
      for (const d of res.sandbox.devices) {
        const st = d.running ? C.green('UP  ') : C.dim('DOWN')
        console.log(
          `  ${st} ${d.name.padEnd(10)} ${d.model.padEnd(12)} ifs=[${d.interfaces.map((i) => i.name).join(', ')}]` +
            (d.prompt ? `  ${C.dim(d.prompt)}` : ''),
        )
      }
      for (const l of res.sandbox.links) {
        console.log(`  link ${l.a} ${l.aPort} <--> ${l.b} ${l.bPort}`)
      }
    }
    return 0
  }

  if (sub === 'deploy') {
    const specData = flags.spec ? await readJsonFile(flags.spec) : {}
    const res = await proDeployTopology({
      ...conn,
      ...specData,
      ...(flags.name ? { name: String(flags.name) } : {}),
      ...(flags.sandbox !== undefined ? { sandboxId: Number(flags.sandbox) } : {}),
      ...(flags.scenario ? { scenario: String(flags.scenario) } : {}),
      ...(flags.preset ? { preset: String(flags.preset) } : {}),
      ...(flags.topology ? { topologyFile: String(flags.topology) } : {}),
      replaceExisting: Boolean(flags.replace),
      dryRun: Boolean(flags['dry-run']),
    })
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2))
      return 0
    }
    const verb = res.dryRun ? C.yellow('[dry-run] plan') : C.green('deployed')
    const rep = res.replaced ? C.dim(` (${res.replaced.mode}: #${res.replaced.from} -> #${res.replaced.to})`) : ''
    console.log(
      `${verb} sandbox "${res.sandboxName}"${res.sandboxId ? ` (#${res.sandboxId})` : ''}${rep}: ${res.devices.length} devices, ${res.links.length} links`,
    )
    for (const d of res.devices) {
      console.log(
        `  ${d.name.padEnd(10)} ${d.requestedModel} -> ${d.proModel}${d.id ? ` (id=${d.id})` : ''}` +
          (d.syntaxFamily ? C.dim(` [${d.syntaxFamily}]`) : '') +
          (d.isCustom ? C.yellow(' [third-party]') : ''),
      )
    }
    for (const l of res.links) {
      console.log(`  link ${l.a} ${l.aPort} <--> ${l.b} ${l.bPort}`)
    }
    for (const w of res.warnings ?? []) {
      console.log(`  ${C.yellow('warn:')} ${w}`)
    }
    return 0
  }

  if (sub === 'start') {
    const printed = new Set()
    const res = await proStartDevices({
      ...conn,
      ...sandboxSelector(flags),
      ...(flags.device ? { devices: String(flags.device).split(',').map((s) => s.trim()).filter(Boolean) } : {}),
      waitForCli: !flags['no-wait'],
      ...(flags.timeout ? { perDeviceTimeoutMs: Number(flags.timeout) } : {}),
      onProgress: (ev) => {
        if (flags.json) return
        if (ev.phase === 'device-ready') {
          printed.add(ev.name)
          const mark = ev.ready ? C.green('✓') : C.red('✗')
          console.log(
            `  ${mark} ${ev.name.padEnd(12)} ${String(ev.model).padEnd(12)} ${(ev.waitedMs / 1000).toFixed(1)}s ${ev.prompt || ev.error || ''}`,
          )
        }
      },
    })
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2))
      return res.ok ? 0 : 1
    }
    for (const d of res.devices) {
      if (printed.has(d.name)) continue
      const mark = d.ready ? C.green('✓') : C.red('✗')
      console.log(`  ${mark} ${d.name.padEnd(12)} ${d.model.padEnd(12)} ${(d.waitedMs / 1000).toFixed(1)}s ${d.prompt || d.error || ''}`)
    }
    return res.ok ? 0 : 1
  }

  if (sub === 'stop') {
    const res = await proStopDevices({
      ...conn,
      ...sandboxSelector(flags),
      ...(flags.device ? { devices: String(flags.device).split(',').map((s) => s.trim()).filter(Boolean) } : {}),
    })
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2))
      return 0
    }
    console.log(`stopped ${res.stopped} device(s) in sandbox #${res.sandboxId}`)
    return 0
  }

  if (sub === 'apply') {
    const configDir = rest[0] || flags['config-dir']
    const res = await proApplyConfigs({
      ...conn,
      ...sandboxSelector(flags),
      ...(configDir ? { configDir: String(configDir) } : {}),
      ...(flags.scenario ? { scenario: String(flags.scenario), usePresetConfig: true } : {}),
      save: Boolean(flags.save),
      normaliseInterfaces: !flags['no-normalise'],
      strict: Boolean(flags.strict),
    })
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2))
      return res.ok ? 0 : 1
    }
    for (const rw of res.rewrites ?? []) {
      console.log(`  ${C.dim('note:')} ${rw}`)
    }
    for (const sk of res.skipped ?? []) {
      console.log(`  ${C.yellow('skip:')} ${sk.file} (${sk.reason})`)
    }
    if (res.unconfiguredDevices?.length) {
      console.log(`  ${C.yellow('unconfigured:')} ${res.unconfiguredDevices.join(', ')}`)
    }
    for (const r of res.results) {
      if (r.ok) console.log(`  ${C.green('✓')} ${r.device}: ${r.applied}/${r.total} lines${r.saved ? ' (saved)' : ''}`)
      else {
        console.log(`  ${C.red('✗')} ${r.device}: line ${r.failedAt?.line} (${r.failedAt?.command}) -> ${r.failedAt?.error}`)
        if (r.failedAt?.hint) console.log(`    ${C.yellow(r.failedAt.hint)}`)
      }
    }
    return res.ok ? 0 : 1
  }

  if (sub === 'query') {
    const res = await proQueryDevice({
      ...conn,
      ...sandboxSelector(flags),
      device: String(flags.device || rest[0] || ''),
      command: String(flags.command || rest.slice(1).join(' ') || ''),
      ...(flags.timeout ? { timeoutMs: Number(flags.timeout) } : {}),
    })
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2))
      return res.ok ? 0 : 1
    }
    if (res.rewrite) console.error(C.dim(`note: ${res.rewrite}`))
    if (!res.ok) {
      console.error(C.red('error:') + ' ' + (res.error || 'query failed'))
      if (res.hint) console.error(C.yellow(res.hint))
      if (res.output) console.log(res.output)
      return 1
    }
    console.log(res.output)
    return 0
  }

  if (sub === 'wait') {
    const res = await proWaitForCondition({
      ...conn,
      ...sandboxSelector(flags),
      device: String(flags.device || rest[0] || ''),
      ...(flags.preset ? { preset: String(flags.preset) } : {}),
      ...(flags.target ? { target: String(flags.target) } : {}),
      ...(flags.command ? { command: String(flags.command) } : {}),
      ...(flags.contains ? { contains: String(flags.contains) } : {}),
      ...(flags.matches ? { matches: String(flags.matches) } : {}),
      ...(flags.timeout ? { timeoutMs: Number(flags.timeout) } : {}),
    })
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2))
      return res.ok ? 0 : 1
    }
    console.log(`${res.ok ? C.green('converged') : C.red('timeout')}: ${res.why} (${(res.waitedMs / 1000).toFixed(1)}s)`)
    return res.ok ? 0 : 1
  }

  if (sub === 'verify') {
    const scenario = rest[0] || flags.scenario
    const checks = flags.checks ? await readJsonFile(flags.checks) : undefined
    const res = await proVerifyLab({
      ...conn,
      ...sandboxSelector(flags),
      scenario,
      ...(flags.preset ? { preset: String(flags.preset) } : {}),
      checks,
      ...(flags.wait ? { waitMs: Number(flags.wait) } : {}),
      ...(flags.timeout ? { timeoutMs: Number(flags.timeout) } : {}),
    })
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2))
      return res.ok === false ? 1 : 0
    }
    console.log(formatAcceptance(res))
    return res.ok === false ? 1 : 0
  }

  if (sub === 'backup') {
    const res = await proBackupConfigs({
      ...conn,
      ...sandboxSelector(flags),
      ...(flags.out ? { outDir: String(flags.out) } : {}),
      ...(flags.device ? { devices: String(flags.device).split(',').map((s) => s.trim()).filter(Boolean) } : {}),
    })
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2))
      return res.ok ? 0 : 1
    }
    console.log(`backed up ${res.captured}/${res.total} device(s)${res.outDir ? ` -> ${res.outDir}` : ''}`)
    return res.ok ? 0 : 1
  }

  if (sub === 'report') {
    const scenario = rest[0] || flags.scenario
    const checks = flags.checks ? await readJsonFile(flags.checks) : undefined
    const res = await proWriteReport({
      ...conn,
      ...sandboxSelector(flags),
      scenario,
      ...(flags.preset ? { preset: String(flags.preset) } : {}),
      checks,
      ...(flags.out ? { out: String(flags.out) } : {}),
      ...(flags.title ? { title: String(flags.title) } : {}),
      ...(flags.goal ? { goal: String(flags.goal) } : {}),
      ...(flags.wait ? { waitMs: Number(flags.wait) } : {}),
    })
    if (flags.json) {
      console.log(JSON.stringify({ path: res.path, bytes: res.bytes, sandboxId: res.sandboxId, verdict: res.verdict }, null, 2))
      return 0
    }
    console.log(`${C.green('wrote')} ${res.path} (${Math.max(1, Math.round(res.bytes / 1024))} kB)`)
    return 0
  }

  if (sub === 'delete') {
    const client = new EnspProClient(conn)
    try {
      let sid = flags.sandbox !== undefined ? Number(flags.sandbox) : null
      if (!sid && flags.name) {
        const found = await client.findSandboxByName(String(flags.name))
        if (!found) throw new Error(`sandbox "${flags.name}" not found`)
        sid = found.id
      }
      if (!sid) throw new Error('pass --sandbox <id> or --name <name>')
      await client.deleteSandboxes([sid])
      if (flags.json) console.log(JSON.stringify({ ok: true, deleted: sid }, null, 2))
      else console.log(`deleted sandbox #${sid}`)
      return 0
    } finally {
      client.close()
    }
  }

  if (sub === 'run') {
    const specData = flags.spec ? await readJsonFile(flags.spec) : {}
    const res = await proRunLab({
      ...conn,
      ...specData,
      ...(flags.name ? { name: String(flags.name) } : {}),
      ...(flags.sandbox !== undefined ? { sandboxId: Number(flags.sandbox) } : {}),
      ...(flags.scenario ? { scenario: String(flags.scenario) } : {}),
      ...(flags.preset ? { preset: String(flags.preset) } : {}),
      ...(flags['verify-preset'] ? { verifyPreset: String(flags['verify-preset']) } : {}),
      ...(flags.topology ? { topologyFile: String(flags.topology) } : {}),
      ...(flags['config-dir'] ? { configDir: String(flags['config-dir']) } : {}),
      ...(flags.backup ? { backupDir: String(flags.backup) } : {}),
      ...(flags.report ? { reportOut: String(flags.report) } : {}),
      ...(flags.save ? { save: true } : {}),
      ...(flags.replace ? { replaceExisting: true } : {}),
      ...(flags['skip-doctor'] ? { skipDoctor: true } : {}),
      ...(flags['skip-start'] ? { skipStart: true } : {}),
      ...(flags['skip-verify'] ? { skipVerify: true } : {}),
    })
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2))
      return res.ok ? 0 : 1
    }
    if (!res.ok) {
      console.error(C.red(`failed at [${res.failedPhase}]:`) + ' ' + res.error)
      return 1
    }
    console.log(`${C.green('eNSP Pro lab succeeded')}: sandbox "${res.sandboxName}" (#${res.sandboxId})`)
    if (res.phases.report) console.log(`  report: ${res.phases.report.path} (${res.phases.report.bytes} bytes)`)
    return 0
  }

  console.error(C.red('error:') + ` unknown pro subcommand "${sub}"\n`)
  console.log(PRO_HELP)
  return 2
}
