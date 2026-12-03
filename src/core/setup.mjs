/**
 * Portable plugin & MCP installer for Antigravity and OpenAI Codex.
 *
 * Designed for packages distributed via GitHub and npm: nothing in this module
 * hardcodes any machine-specific directory. Every path is resolved at runtime
 * from the caller's home directory (`os.homedir()`), workspace directory, and
 * current package root (`import.meta.url`).
 *
 * When invoked from a transient `npx` cache directory (or when `--npx` is
 * requested), generated MCP configs use `npx -y dsh-ensp mcp` so they keep
 * working after the temporary cache is cleaned up. When invoked from a
 * persistent install (global npm install or local git clone), they default to
 * `process.execPath` + `<pkg>/src/mcp/server.mjs` for instant startup and
 * offline reliability.
 *
 * @module dsh-ensp/setup
 */

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { PACKAGE_NAME, VERSION } from './version.mjs'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
export const PACKAGE_ROOT = path.resolve(THIS_DIR, '..', '..')

export const PLUGIN_DIR_NAME = 'dsh-ensp'
export const MCP_SERVER_NAME = 'dsh-ensp'
export const SKILL_NAMES = ['ensp-lab', 'ensp-troubleshoot']

const CODEX_ENV_VARS = [
  'DSH_ENSP_EXE',
  'ENSP_EXE',
  'DSH_ENSP_ROOT',
  'ENSP_ROOT',
  'DSH_VBOX',
  'ENSP_VBOX',
  'VBOX_MSI_INSTALL_PATH',
  'VBOX_INSTALL_PATH',
  'PATH',
  'USERPROFILE',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
]

/** True when `dir` looks like a transient npx / npm-cache extraction folder. */
export function isTransientPackageRoot(dir) {
  return /[\\/](?:_npx|npm-cache[\\/]_npx|pnpm-dlx|yarn-dlx)[\\/]/i.test(String(dir ?? ''))
}

/** Normalise paths to forward slashes for clean cross-platform JSON/TOML configs. */
function posixPath(p) {
  return String(p).replace(/\\/g, '/')
}

/**
 * Resolve the MCP launch command for the current environment.
 *
 * @param {{useNpx?: boolean, packageRoot?: string, execPath?: string}} [options]
 * @returns {{mode: 'npx'|'local', command: string, args: string[]}}
 */
export function resolveMcpCommand({
  useNpx = false,
  packageRoot = PACKAGE_ROOT,
  execPath = process.execPath,
} = {}) {
  const serverPath = path.join(packageRoot, 'src', 'mcp', 'server.mjs')
  if (useNpx || isTransientPackageRoot(packageRoot) || !existsSync(serverPath)) {
    return {
      mode: 'npx',
      command: 'npx',
      args: ['-y', PACKAGE_NAME, 'mcp'],
    }
  }
  return {
    mode: 'local',
    command: posixPath(execPath),
    args: [posixPath(serverPath)],
  }
}

/** Build the Antigravity `mcp_config.json` payload. */
export function buildAntigravityMcpConfig(options = {}) {
  const launch = resolveMcpCommand(options)
  return {
    mcpServers: {
      [MCP_SERVER_NAME]: {
        command: launch.command,
        args: launch.args,
      },
    },
  }
}

/** Build the Codex `.mcp.json` payload. */
export function buildCodexMcpJson(options = {}) {
  const launch = resolveMcpCommand(options)
  return {
    mcpServers: {
      [MCP_SERVER_NAME]: {
        command: launch.command,
        args: launch.args,
        startup_timeout_sec: 30,
        tool_timeout_sec: 300,
        env_vars: [...CODEX_ENV_VARS],
      },
    },
  }
}

/** Escape one string for a TOML double-quoted literal. */
function tomlString(value) {
  return JSON.stringify(String(value))
}

/** Render the `[mcp_servers.dsh-ensp]` TOML block for Codex `config.toml`. */
export function buildCodexTomlSection(options = {}) {
  const launch = resolveMcpCommand(options)
  const argsList = launch.args.map(tomlString).join(', ')
  const envList = CODEX_ENV_VARS.map(tomlString).join(', ')
  return [
    `[mcp_servers."${MCP_SERVER_NAME}"]`,
    `command = ${tomlString(launch.command)}`,
    `args = [${argsList}]`,
    'startup_timeout_sec = 30',
    'tool_timeout_sec = 300',
    `env_vars = [${envList}]`,
  ].join('\n')
}

/**
 * Idempotently insert, replace, or remove `[mcp_servers."dsh-ensp"]` (and
 * unquoted `[mcp_servers.dsh-ensp]`) in a TOML document without disturbing any
 * other tables or comments.
 *
 * @param {string} content - existing TOML file text
 * @param {string|null} section - replacement section text, or `null` to remove
 * @returns {string}
 */
export function upsertCodexToml(content, section) {
  const lines = String(content ?? '').replace(/\r\n/g, '\n').split('\n')
  const headerRe = /^\s*\[mcp_servers\.(?:"dsh-ensp"|'dsh-ensp'|dsh-ensp)(?:\.[^\]]+)?\]\s*$/
  const anyTableRe = /^\s*\[[^\]]+\]\s*$/

  const kept = []
  let skipping = false
  for (const line of lines) {
    if (headerRe.test(line)) {
      skipping = true
      continue
    }
    if (skipping && anyTableRe.test(line)) {
      skipping = false
    }
    if (!skipping) kept.push(line)
  }

  // Trim trailing blank lines cleanly before re-attaching the section.
  while (kept.length && kept[kept.length - 1].trim() === '') kept.pop()

  if (!section) {
    return kept.length ? kept.join('\n') + '\n' : ''
  }
  if (kept.length) kept.push('')
  kept.push(section)
  return kept.join('\n') + '\n'
}

/**
 * Install or uninstall the native Antigravity plugin bundle.
 *
 * Never touches `~/.gemini/config/config.json`: Antigravity auto-discovers
 * plugins placed under `~/.gemini/config/plugins/<dir>/` (global) or
 * `<workspace>/.agents/plugins/<dir>/` (project-scoped).
 */
export function setupAntigravity({
  homeDir = os.homedir(),
  workspaceDir = null,
  packageRoot = PACKAGE_ROOT,
  execPath = process.execPath,
  useNpx = false,
  dryRun = false,
  uninstall = false,
} = {}) {
  const pluginDir = workspaceDir
    ? path.join(path.resolve(workspaceDir), '.agents', 'plugins', PLUGIN_DIR_NAME)
    : path.join(path.resolve(homeDir), '.gemini', 'config', 'plugins', PLUGIN_DIR_NAME)

  if (uninstall) {
    const existed = existsSync(pluginDir)
    if (existed && !dryRun) rmSync(pluginDir, { recursive: true, force: true })
    return {
      target: 'antigravity',
      action: 'uninstall',
      scope: workspaceDir ? 'workspace' : 'global',
      pluginDir,
      existed,
      dryRun,
    }
  }

  const launch = resolveMcpCommand({ useNpx, packageRoot, execPath })
  const mcpConfig = buildAntigravityMcpConfig({ useNpx, packageRoot, execPath })
  const files = [
    path.join(pluginDir, 'plugin.json'),
    path.join(pluginDir, 'mcp_config.json'),
    path.join(pluginDir, 'rules', 'AGENTS.md'),
    path.join(pluginDir, 'assets', 'icon.webp'),
    ...SKILL_NAMES.map((s) => path.join(pluginDir, 'skills', s, 'SKILL.md')),
  ]

  if (!dryRun) {
    mkdirSync(path.join(pluginDir, 'rules'), { recursive: true })
    mkdirSync(path.join(pluginDir, 'assets'), { recursive: true })
    mkdirSync(path.join(pluginDir, 'skills'), { recursive: true })

    cpSync(path.join(packageRoot, 'plugin.json'), path.join(pluginDir, 'plugin.json'))
    cpSync(path.join(packageRoot, 'rules', 'AGENTS.md'), path.join(pluginDir, 'rules', 'AGENTS.md'))
    cpSync(path.join(packageRoot, 'assets', 'icon.webp'), path.join(pluginDir, 'assets', 'icon.webp'))
    for (const skill of SKILL_NAMES) {
      cpSync(path.join(packageRoot, 'skills', skill), path.join(pluginDir, 'skills', skill), { recursive: true })
    }
    writeFileSync(path.join(pluginDir, 'mcp_config.json'), JSON.stringify(mcpConfig, null, 2) + '\n', 'utf8')
  }

  return {
    target: 'antigravity',
    action: 'install',
    scope: workspaceDir ? 'workspace' : 'global',
    version: VERSION,
    pluginDir,
    mcpMode: launch.mode,
    mcpConfig,
    files,
    dryRun,
  }
}

/**
 * Install or uninstall OpenAI Codex integration (MCP server entry in
 * `config.toml` + skills in `~/.codex/skills/` or `<workspace>/.agents/skills/`
 * + optional personal plugin cache bundle).
 */
export function setupCodex({
  homeDir = os.homedir(),
  workspaceDir = null,
  packageRoot = PACKAGE_ROOT,
  execPath = process.execPath,
  useNpx = false,
  dryRun = false,
  uninstall = false,
} = {}) {
  const codexRoot = workspaceDir
    ? path.join(path.resolve(workspaceDir), '.codex')
    : path.join(path.resolve(homeDir), '.codex')
  const configPath = path.join(codexRoot, 'config.toml')
  const skillsRoot = workspaceDir
    ? path.join(path.resolve(workspaceDir), '.agents', 'skills')
    : path.join(codexRoot, 'skills')
  const installedSkills = SKILL_NAMES.map((s) => path.join(skillsRoot, s))

  if (uninstall) {
    let configUpdated = false
    if (existsSync(configPath)) {
      const before = readFileSync(configPath, 'utf8')
      const after = upsertCodexToml(before, null)
      configUpdated = before !== after
      if (configUpdated && !dryRun) writeFileSync(configPath, after, 'utf8')
    }
    const removedSkills = []
    for (const dir of installedSkills) {
      if (existsSync(dir)) {
        removedSkills.push(dir)
        if (!dryRun) rmSync(dir, { recursive: true, force: true })
      }
    }
    return {
      target: 'codex',
      action: 'uninstall',
      scope: workspaceDir ? 'workspace' : 'global',
      configPath,
      configUpdated,
      removedSkills,
      dryRun,
    }
  }

  const launch = resolveMcpCommand({ useNpx, packageRoot, execPath })
  const tomlSection = buildCodexTomlSection({ useNpx, packageRoot, execPath })
  const existing = existsSync(configPath) ? readFileSync(configPath, 'utf8') : ''
  const nextToml = upsertCodexToml(existing, tomlSection)

  if (!dryRun) {
    mkdirSync(codexRoot, { recursive: true })
    writeFileSync(configPath, nextToml, 'utf8')
    mkdirSync(skillsRoot, { recursive: true })
    for (const skill of SKILL_NAMES) {
      cpSync(path.join(packageRoot, 'skills', skill), path.join(skillsRoot, skill), { recursive: true })
    }
  }

  return {
    target: 'codex',
    action: 'install',
    scope: workspaceDir ? 'workspace' : 'global',
    version: VERSION,
    configPath,
    skillsRoot,
    skills: installedSkills,
    mcpMode: launch.mode,
    tomlSection,
    dryRun,
  }
}

/**
 * Produce copy-pasteable MCP snippets for any client (Antigravity, Codex,
 * Claude Desktop, Cursor) without writing any files.
 */
export function renderMcpSnippets(options = {}) {
  const launch = resolveMcpCommand(options)
  return {
    mode: launch.mode,
    json: buildAntigravityMcpConfig(options),
    codexPluginMcp: buildCodexMcpJson(options),
    codexToml: buildCodexTomlSection(options),
  }
}
