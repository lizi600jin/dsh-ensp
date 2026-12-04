/**
 * Tests for Antigravity & Codex plugin adapters, portable setup installer,
 * upgraded MCP server protocol, workflow tools, and core console/path fixes.
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { runAcceptance } from '../src/core/acceptance.mjs'
import { twoPcLab } from '../src/core/build.mjs'
import { ConsoleSession } from '../src/core/console.mjs'
import { vboxCandidates, enspCandidates } from '../src/core/paths.mjs'
import {
  PACKAGE_ROOT,
  SKILL_NAMES,
  isTransientPackageRoot,
  renderMcpSnippets,
  resolveMcpCommand,
  setupAntigravity,
  setupCodex,
  upsertCodexToml,
} from '../src/core/setup.mjs'
import { renderTopologyMermaid, writeTopology } from '../src/core/topology.mjs'
import { backupConfigs, inspectTopology, runLabWorkflow, waitForCondition } from '../src/core/workflow.mjs'
import { dispatchRequest } from '../src/mcp/server.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PKG = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'))

const ANTIGRAVITY_ALLOWED_FIELDS = new Set([
  'name',
  'displayName',
  'version',
  'description',
  'logo',
  'suggestedPrompts',
  'author',
  'homepage',
  'repository',
  'disabled',
])

// ---------------------------------------------------------------------------
// Manifest & Bundle Portability Tests
// ---------------------------------------------------------------------------

test('Antigravity plugin.json conforms strictly to schema and stays synced with package.json', () => {
  const manifest = JSON.parse(readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'))
  for (const key of Object.keys(manifest)) {
    assert.ok(ANTIGRAVITY_ALLOWED_FIELDS.has(key), `unexpected top-level field in plugin.json: ${key}`)
  }
  assert.equal(manifest.name, 'dsh-ensp')
  assert.equal(manifest.version, PKG.version)
  assert.ok(manifest.logo && !path.isAbsolute(manifest.logo) && !manifest.logo.startsWith('http'))
  assert.ok(existsSync(path.join(REPO_ROOT, manifest.logo)), 'plugin.json logo must exist')
  assert.ok(Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length === 3)
})

test('Antigravity mcp_config.json and rules/AGENTS.md are valid and portable', () => {
  const mcp = JSON.parse(readFileSync(path.join(REPO_ROOT, 'mcp_config.json'), 'utf8'))
  assert.ok(mcp.mcpServers['dsh-ensp'], 'MCP server name must be prefixed with plugin name')
  assert.equal(mcp.mcpServers['dsh-ensp'].command, 'npx')
  assert.deepEqual(mcp.mcpServers['dsh-ensp'].args, ['-y', 'dsh-ensp', 'mcp'])

  const rulesPath = path.join(REPO_ROOT, 'rules', 'AGENTS.md')
  assert.ok(existsSync(rulesPath))
  const rulesText = readFileSync(rulesPath, 'utf8')
  assert.ok(!rulesText.startsWith('---'), 'plugin rules/AGENTS.md must not contain YAML frontmatter')
  assert.ok(Buffer.byteLength(rulesText, 'utf8') < 24000, 'rules/AGENTS.md must stay under 24KB')
})

test('Codex .codex-plugin/plugin.json and .mcp.json conform to Codex plugin spec', () => {
  const manifest = JSON.parse(readFileSync(path.join(REPO_ROOT, '.codex-plugin', 'plugin.json'), 'utf8'))
  assert.equal(manifest.name, 'dsh-ensp')
  assert.equal(manifest.version, PKG.version)
  assert.equal(manifest.skills, './skills/')
  assert.equal(manifest.mcpServers, './.mcp.json')
  assert.ok(existsSync(path.join(REPO_ROOT, manifest.skills)))
  assert.ok(existsSync(path.join(REPO_ROOT, manifest.mcpServers)))
  assert.ok(manifest.interface?.logo?.startsWith('./'))
  assert.ok(existsSync(path.join(REPO_ROOT, manifest.interface.logo)))

  const mcp = JSON.parse(readFileSync(path.join(REPO_ROOT, '.mcp.json'), 'utf8'))
  const entry = mcp.mcpServers['dsh-ensp']
  assert.ok(entry)
  assert.equal(entry.command, 'npx')
  assert.ok(entry.tool_timeout_sec >= 240, 'Codex tool_timeout_sec must accommodate device boot timeouts')
  assert.ok(Array.isArray(entry.env_vars) && entry.env_vars.includes('ENSP_EXE'))
})

test('shared skills include valid YAML frontmatter and Codex openai.yaml metadata', () => {
  for (const name of SKILL_NAMES) {
    const skillMd = readFileSync(path.join(REPO_ROOT, 'skills', name, 'SKILL.md'), 'utf8')
    assert.match(skillMd, /^---\r?\n[\s\S]*?\r?\n---/, `${name}/SKILL.md needs YAML frontmatter`)
    assert.match(skillMd, new RegExp(`name:\\s*${name}\\b`))
    assert.match(skillMd, /description:/)

    const openaiYaml = readFileSync(path.join(REPO_ROOT, 'skills', name, 'agents', 'openai.yaml'), 'utf8')
    assert.match(openaiYaml, /display_name:/)
    assert.match(openaiYaml, /short_description:/)
  }
})

test('shipped manifests, rules, skills, and package.json contain zero hardcoded developer paths', () => {
  const files = [
    'plugin.json',
    'mcp_config.json',
    '.codex-plugin/plugin.json',
    '.mcp.json',
    'rules/AGENTS.md',
    'package.json',
    ...SKILL_NAMES.flatMap((s) => [`skills/${s}/SKILL.md`, `skills/${s}/agents/openai.yaml`]),
  ]
  const forbidden = /(?:[A-Za-z]:\\Users\\|[A-Za-z]:\/Users\/|D:\\DSH|D:\/DSH|\/Users\/[A-Za-z0-9_.-]+\/)/i
  for (const rel of files) {
    const content = readFileSync(path.join(REPO_ROOT, rel), 'utf8')
    assert.doesNotMatch(content, forbidden, `${rel} must not contain any hardcoded local path`)
  }
  for (const requiredEntry of ['plugin.json', 'mcp_config.json', '.codex-plugin/plugin.json', '.mcp.json', 'skills', 'rules']) {
    assert.ok(PKG.files.includes(requiredEntry), `package.json files must publish ${requiredEntry}`)
  }
})

// ---------------------------------------------------------------------------
// Portable Setup Installer / Uninstaller Tests
// ---------------------------------------------------------------------------

test('resolveMcpCommand switches to npx for transient cache dirs and --npx flag', () => {
  assert.equal(isTransientPackageRoot('C:\\Users\\alice\\AppData\\Local\\npm-cache\\_npx\\abc\\node_modules\\dsh-ensp'), true)
  assert.equal(isTransientPackageRoot(PACKAGE_ROOT), false)

  const npxCmd = resolveMcpCommand({ useNpx: true })
  assert.equal(npxCmd.mode, 'npx')
  assert.equal(npxCmd.command, 'npx')
  assert.deepEqual(npxCmd.args, ['-y', 'dsh-ensp', 'mcp'])

  const localCmd = resolveMcpCommand({ useNpx: false, packageRoot: PACKAGE_ROOT, execPath: 'C:\\Program Files\\nodejs\\node.exe' })
  assert.equal(localCmd.mode, 'local')
  assert.equal(localCmd.command, 'C:/Program Files/nodejs/node.exe')
  assert.match(localCmd.args[0], /src\/mcp\/server\.mjs$/)
})

test('setupAntigravity installs and uninstalls cleanly in isolated home and workspace dirs', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-ensp-agy-'))
  try {
    const res = setupAntigravity({ homeDir: dir, useNpx: true })
    assert.equal(res.action, 'install')
    assert.equal(res.scope, 'global')
    assert.ok(existsSync(path.join(res.pluginDir, 'plugin.json')))
    assert.ok(existsSync(path.join(res.pluginDir, 'mcp_config.json')))
    assert.ok(existsSync(path.join(res.pluginDir, 'rules', 'AGENTS.md')))
    assert.ok(existsSync(path.join(res.pluginDir, 'assets', 'icon.webp')))
    assert.ok(existsSync(path.join(res.pluginDir, 'skills', 'ensp-lab', 'SKILL.md')))
    // Must never touch Antigravity's config.json
    assert.equal(existsSync(path.join(dir, '.gemini', 'config', 'config.json')), false)

    const ws = setupAntigravity({ workspaceDir: dir, useNpx: true })
    assert.equal(ws.scope, 'workspace')
    assert.ok(ws.pluginDir.endsWith(path.join('.agents', 'plugins', 'dsh-ensp')))
    assert.ok(existsSync(path.join(ws.pluginDir, 'plugin.json')))

    const removed = setupAntigravity({ homeDir: dir, uninstall: true })
    assert.equal(removed.existed, true)
    assert.equal(existsSync(res.pluginDir), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('setupCodex idempotently updates config.toml without clobbering user settings and uninstalls cleanly', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-ensp-codex-'))
  try {
    const codexDir = path.join(dir, '.codex')
    const cfgPath = path.join(codexDir, 'config.toml')
    const existing = [
      'model = "gpt-5-codex"',
      '',
      '[mcp_servers.other]',
      'command = "node"',
      'args = ["other.js"]',
      '',
    ].join('\n')
    setupCodex({ homeDir: dir, dryRun: true })
    assert.equal(existsSync(cfgPath), false, 'dry-run must not write files')

    // Pre-populate unrelated user config
    const res1 = setupCodex({ homeDir: dir, useNpx: true })
    writeFileSync(cfgPath, existing + '\n' + res1.tomlSection + '\n', 'utf8')

    // Re-running must replace only dsh-ensp and keep `model` + `other` intact
    const res2 = setupCodex({ homeDir: dir, useNpx: false })
    const afterInstall = readFileSync(cfgPath, 'utf8')
    assert.match(afterInstall, /model = "gpt-5-codex"/)
    assert.match(afterInstall, /\[mcp_servers\.other\]/)
    assert.equal((afterInstall.match(/\[mcp_servers\."dsh-ensp"\]/g) || []).length, 1)
    assert.match(afterInstall, /tool_timeout_sec = 300/)
    assert.ok(existsSync(path.join(dir, '.codex', 'skills', 'ensp-lab', 'SKILL.md')))
    assert.ok(existsSync(path.join(dir, '.codex', 'skills', 'ensp-troubleshoot', 'SKILL.md')))
    assert.equal(res2.mcpMode, 'local')

    // Uninstall removes only dsh-ensp section and skills
    const un = setupCodex({ homeDir: dir, uninstall: true })
    assert.equal(un.configUpdated, true)
    assert.equal(un.removedSkills.length, 2)
    const afterUninstall = readFileSync(cfgPath, 'utf8')
    assert.match(afterUninstall, /model = "gpt-5-codex"/)
    assert.match(afterUninstall, /\[mcp_servers\.other\]/)
    assert.doesNotMatch(afterUninstall, /dsh-ensp/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('upsertCodexToml handles both quoted and unquoted headers cleanly', () => {
  const raw = '[mcp_servers.dsh-ensp]\ncommand = "old"\n\n[profiles.fast]\nmodel = "o4"\n'
  const replaced = upsertCodexToml(raw, '[mcp_servers."dsh-ensp"]\ncommand = "new"')
  assert.doesNotMatch(replaced, /command = "old"/)
  assert.match(replaced, /\[profiles\.fast\]\nmodel = "o4"/)
  assert.match(replaced, /command = "new"/)
  assert.ok(renderMcpSnippets({ useNpx: true }).codexToml.includes('tool_timeout_sec = 300'))
})

// ---------------------------------------------------------------------------
// Core Fixes: sysname tracking + env var path detection
// ---------------------------------------------------------------------------

test('ConsoleSession updates tracked hostname after sysname so system view stays system view', async () => {
  class FakeSocket extends EventEmitter {
    setEncoding() {}
    destroy() {}
    write(chunk) {
      const cmd = chunk.replace(/\r$/, '')
      if (cmd === '') {
        setImmediate(() => this.emit('data', '\r\n<Huawei>'))
      } else if (cmd === 'system-view') {
        setImmediate(() => this.emit('data', 'system-view\r\nEnter system view.\r\n[Huawei]'))
      } else if (cmd === 'sysname R1-CORE') {
        setImmediate(() => this.emit('data', 'sysname R1-CORE\r\n[R1-CORE]'))
      } else if (cmd === 'interface GigabitEthernet0/0/0') {
        setImmediate(() => this.emit('data', 'interface GigabitEthernet0/0/0\r\n[R1-CORE-GigabitEthernet0/0/0]'))
      } else if (cmd === 'quit') {
        setImmediate(() => this.emit('data', 'quit\r\n[R1-CORE]'))
      }
    }
  }

  const session = new ConsoleSession(new FakeSocket(), 'R1')
  await session.prime()
  assert.equal(session.hostname, 'Huawei')
  assert.equal(session.view, 'user')

  await session.ensureSystemView()
  assert.equal(session.view, 'system')

  const renamed = await session.exec('sysname R1-CORE')
  assert.equal(renamed.ok, true)
  assert.equal(session.hostname, 'R1-CORE')
  assert.equal(session.view, 'system', 'dashed new hostname must still be recognised as system view')

  const enteredIf = await session.exec('interface GigabitEthernet0/0/0')
  assert.equal(enteredIf.view, 'sub')

  const exitedIf = await session.exec('quit')
  assert.equal(exitedIf.view, 'system')
})

test('paths.mjs honours ENSP_ROOT, ENSP_VBOX and VBOX_MSI_INSTALL_PATH env vars', () => {
  const saved = {
    ENSP_ROOT: process.env.ENSP_ROOT,
    ENSP_VBOX: process.env.ENSP_VBOX,
    VBOX_MSI_INSTALL_PATH: process.env.VBOX_MSI_INSTALL_PATH,
  }
  try {
    process.env.ENSP_ROOT = 'X:\\Custom\\eNSP'
    process.env.ENSP_VBOX = 'X:\\Custom\\VBox\\VBoxManage.exe'
    process.env.VBOX_MSI_INSTALL_PATH = 'Y:\\VirtualBox'

    const e = enspCandidates()
    const v = vboxCandidates()
    assert.ok(e.some((c) => c.source === 'ENSP_ROOT' && /eNSP_Client\.exe$/i.test(c.path)))
    assert.ok(v.some((c) => c.source === 'ENSP_VBOX' && c.path === 'X:\\Custom\\VBox\\VBoxManage.exe'))
    assert.ok(v.some((c) => c.source === 'VBOX_MSI_INSTALL_PATH' && /VBoxManage\.exe$/i.test(c.path)))
  } finally {
    for (const [k, val] of Object.entries(saved)) {
      if (val === undefined) delete process.env[k]
      else process.env[k] = val
    }
  }
})

// ---------------------------------------------------------------------------
// New Workflow Features: inspect, backup, wait, custom verify, run_lab
// ---------------------------------------------------------------------------

test('inspectTopology resolves devices, links, ports, and Mermaid diagram offline', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-ensp-inspect-'))
  try {
    const file = path.join(dir, 'lab.topo')
    const topo = twoPcLab({ vlan: 20 })
    await writeTopology(file, topo)
    const info = await inspectTopology(file)
    assert.equal(info.devices, 3)
    assert.equal(info.links, 2)
    assert.equal(info.deviceList.find((d) => d.name === 'SW1').comPort, 2000)
    assert.equal(info.linkList.find((l) => l.a === 'PC1').aPort, 'Ethernet0/0/1')
    assert.match(info.mermaid, /^graph LR/)
    assert.match(renderTopologyMermaid(topo), /SW1 \(S5700 :2000\)/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('backupConfigs captures live configs and writes <device>.cfg files', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-ensp-backup-'))
  try {
    const topoFile = path.join(dir, 'lab.topo')
    await writeTopology(topoFile, twoPcLab())
    const outDir = path.join(dir, 'saved')
    const res = await backupConfigs({
      topology: topoFile,
      outDir,
      query: async ({ command }) => ({
        ok: true,
        output: `${command}\n#\nsysname SW1\nvlan 10\n#\nreturn\n<SW1>`,
      }),
    })
    assert.equal(res.ok, true)
    assert.equal(res.captured, 1)
    const saved = readFileSync(path.join(outDir, 'SW1.cfg'), 'utf8')
    assert.match(saved, /sysname SW1/)
    assert.doesNotMatch(saved, /<SW1>/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waitForCondition retries until converged and aborts immediately on VRP syntax error', async () => {
  let calls = 0
  const okRes = await waitForCondition({
    port: 2000,
    preset: 'ospf-full',
    target: '2.2.2.2',
    intervalMs: 10,
    timeoutMs: 1000,
    query: async () => {
      calls += 1
      return {
        ok: true,
        output: calls < 3 ? 'display ospf peer brief\n2.2.2.2  ExStart\n<R1>' : 'display ospf peer brief\n2.2.2.2  Full\n<R1>',
      }
    },
  })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.converged, true)
  assert.equal(okRes.attempts, 3)

  let errCalls = 0
  const badRes = await waitForCondition({
    port: 2000,
    command: 'display bogus',
    contains: 'ok',
    intervalMs: 10,
    timeoutMs: 1000,
    query: async () => {
      errCalls += 1
      return { ok: true, output: 'display bogus\nError: Unrecognized command found at ^ position.\n<R1>' }
    },
  })
  assert.equal(badRes.ok, false)
  assert.equal(errCalls, 1, 'VRP syntax rejection must stop immediately without retrying')
})

test('runAcceptance supports custom checks without a built-in scenario id', async () => {
  const ports = new Map([['R1', 2000]])
  const report = await runAcceptance({
    ports,
    checks: [{ id: 'loopback-up', device: 'R1', command: 'display ip interface brief', contains: 'LoopBack0' }],
    waitMs: 0,
    query: async () => ({ ok: true, output: 'display ip interface brief\nLoopBack0  1.1.1.1/32  up  up\n<R1>' }),
  })
  assert.equal(report.ok, true)
  assert.equal(report.source, 'custom')
  assert.equal(report.passed, 1)
})

test('runLabWorkflow orchestrates all phases and stops cleanly with diagnostics on failure', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-ensp-wf-'))
  try {
    const topoFile = path.join(dir, 'lab.topo')
    const okRun = await runLabWorkflow({
      topology: topoFile,
      preset: 'two-pc',
      configs: [{ device: 'SW1', script: 'vlan 10\n quit' }],
      checks: [{ id: 'vlan-10', device: 'SW1', command: 'display vlan', contains: '10' }],
      deps: {
        doctor: () => ({ ok: true, failed: [], warned: [], skipped: [], checks: [] }),
        checkTopologySupport: () => ({ ok: true, blocked: [] }),
        launchEnsp: async () => ({ pid: 1234, hwnd: '999', reused: false }),
        startAllDevices: async () => ({
          allReady: true,
          ready: 1,
          total: 1,
          devices: [{ name: 'SW1', port: 2000, ready: true, prompt: '<Huawei>', waitedMs: 500 }],
        }),
        pushConfigMany: async ({ targets }) =>
          targets.map((t) => ({ device: t.device, ok: true, applied: 2, total: 2, saved: false, failedAt: null })),
        runAcceptance: async () => ({
          scenario: 'custom',
          ok: true,
          source: 'custom',
          passed: 1,
          failed: 0,
          unverified: 0,
          total: 1,
          results: [{ id: 'vlan-10', device: 'SW1', command: 'display vlan', pass: true, why: 'contains "10"', waitedMs: 0 }],
        }),
      },
    })
    assert.equal(okRun.ok, true)
    assert.equal(okRun.phases.topology.action, 'built')
    assert.equal(okRun.phases.apply.configured, 1)
    assert.equal(okRun.phases.verify.passed, 1)

    const failRun = await runLabWorkflow({
      topology: topoFile,
      deps: {
        doctor: () => ({
          ok: false,
          failed: ['ensp-installed'],
          warned: [],
          skipped: [],
          checks: [{ id: 'ensp-installed', status: 'fail', detail: 'missing', fix: 'Install eNSP' }],
        }),
        checkTopologySupport: () => ({ ok: true, blocked: [] }),
      },
    })
    assert.equal(failRun.ok, false)
    assert.equal(failRun.failedPhase, 'doctor')
    assert.match(failRun.error, /Install eNSP/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Upgraded MCP Server Protocol + Subprocess Liveness Tests
// ---------------------------------------------------------------------------

test('MCP server supports tools with annotations/required, resources, prompts, and notifications', async () => {
  const init = await dispatchRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })
  assert.ok(init.result.capabilities.tools)
  assert.ok(init.result.capabilities.resources)
  assert.ok(init.result.capabilities.prompts)

  // Notification must produce null (no response)
  assert.equal(await dispatchRequest({ jsonrpc: '2.0', method: 'notifications/initialized' }), null)

  const list = await dispatchRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.equal(list.result.tools.length, 33)
  const applyTool = list.result.tools.find((t) => t.name === 'ensp_apply')
  assert.deepEqual(applyTool.inputSchema.required, ['port', 'script'])
  assert.equal(applyTool.annotations.readOnlyHint, false)

  const inspectTool = list.result.tools.find((t) => t.name === 'ensp_inspect_topology')
  assert.equal(inspectTool.annotations.readOnlyHint, true)

  const resList = await dispatchRequest({ jsonrpc: '2.0', id: 3, method: 'resources/list' })
  assert.ok(resList.result.resources.some((r) => r.uri === 'ensp://models'))

  const modelsRes = await dispatchRequest({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'ensp://models' } })
  const models = JSON.parse(modelsRes.result.contents[0].text)
  assert.ok(models.some((m) => m.model === 'AR2220'))

  const promptsList = await dispatchRequest({ jsonrpc: '2.0', id: 5, method: 'prompts/list' })
  assert.ok(promptsList.result.prompts.some((p) => p.name === 'ensp-full-lab'))

  const fullLabPrompt = await dispatchRequest({
    jsonrpc: '2.0',
    id: 6,
    method: 'prompts/get',
    params: { name: 'ensp-full-lab', arguments: { scenario: 'ospf-single' } },
  })
  assert.match(fullLabPrompt.result.messages[0].content.text, /ospf-single/)
})

test('CLI `ensp mcp` stays alive on stdio and answers MCP initialize', async () => {
  const cli = path.join(REPO_ROOT, 'src', 'cli', 'ensp.mjs')
  const child = spawn(process.execPath, [cli, 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'] })
  try {
    const response = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ensp mcp timed out')), 5000)
      let buf = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        buf += chunk
        const idx = buf.indexOf('\n')
        if (idx >= 0) {
          clearTimeout(timer)
          resolve(JSON.parse(buf.slice(0, idx)))
        }
      })
      child.once('exit', (code) => {
        clearTimeout(timer)
        reject(new Error(`ensp mcp exited prematurely with code ${code}`))
      })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n')
    })
    assert.equal(response.id, 1)
    assert.equal(response.result.serverInfo.name, 'dsh-ensp')
  } finally {
    child.stdin.end()
    child.kill()
  }
})
