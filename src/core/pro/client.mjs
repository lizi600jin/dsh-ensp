/**
 * High-level eNSP Pro REST + STOMP API client.
 *
 * Covers the complete eNSP Pro lab lifecycle without browser automation or
 * external dependencies:
 * - standalone passwordless login (`GET /api/login?service=<origin>`) + optional
 *   credential login (`POST /api/login`) and automatic session re-auth on
 *   expired session (`code: 50010005` / `50070014`);
 * - sandbox CRUD & pagination;
 * - live device-type catalog & imported-image inspection (including third-party
 *   imported `CUSTOM-IPS` and `CUSTOM-DDOS`);
 * - batch device creation, canvas positioning, deletion, start / stop / reboot;
 * - link creation & deletion;
 * - PC / endpoint attribute configuration (`updateAttrs` / `refreshAttrs`);
 * - multiplexed STOMP-over-WebSocket console sessions (`openConsole`).
 *
 * @module dsh-ensp/pro/client
 */

import { openProConsole } from './console.mjs'
import { ProHttpClient, normaliseBaseUrl } from './http.mjs'
import {
  DEVICE_ERROR_STATES,
  DEVICE_READY_STATES,
  PRO_STATUS,
  buildDeviceInterfaces,
  classifyDeviceType,
  isDeviceTypeAvailable,
  resolveDeviceInterface,
  resolveProDeviceType,
} from './models.mjs'
import { ProStompClient } from './stomp.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Auth-expired codes returned by eNSP Pro backend. */
const AUTH_EXPIRED_CODES = new Set([50010005, 50070014])

/**
 * Resolve eNSP Pro connection settings from explicit options and environment variables.
 *
 * @param {object} [options]
 * @param {string} [options.url]
 * @param {string} [options.username]
 * @param {string} [options.password]
 * @param {boolean} [options.insecure]
 * @param {number} [options.timeoutMs]
 */
export function resolveProConfig(options = {}) {
  const url = options.url || process.env.ENSP_PRO_URL || ''
  if (!url) {
    const err = new Error(
      'eNSP Pro URL is not configured (ENSP_PRO_URL is unset and no url was provided). ' +
        'Ask the user for their eNSP Pro server address (e.g. https://<ip>:8443) before retrying.',
    )
    err.code = 'ENSP_PRO_URL_MISSING'
    err.needsUserInput = ['url']
    throw err
  }
  const insecureEnv = process.env.ENSP_PRO_INSECURE
  const insecure =
    options.insecure !== undefined
      ? Boolean(options.insecure)
      : insecureEnv !== undefined
        ? !/^(0|false|no)$/i.test(String(insecureEnv).trim())
        : true

  return {
    baseUrl: normaliseBaseUrl(url),
    username: options.username ?? process.env.ENSP_PRO_USER ?? null,
    password: options.password ?? process.env.ENSP_PRO_PASSWORD ?? null,
    insecure,
    timeoutMs: options.timeoutMs ?? 30000,
  }
}

/**
 * Full-lifecycle client for a Huawei eNSP Pro server.
 */
export class EnspProClient {
  #http
  #stomp = null
  #stompConnectPromise = null
  #authenticated = false
  #user = null
  #username
  #password
  #insecure
  #lastKeepAlive = 0

  /**
   * @param {object} options
   * @param {string} options.url - e.g. `https://192.168.98.129:8443`
   * @param {string|null} [options.username]
   * @param {string|null} [options.password]
   * @param {boolean} [options.insecure=true]
   * @param {number} [options.timeoutMs=30000]
   * @param {ProHttpClient} [options.http] - injectable transport for tests
   * @param {ProStompClient} [options.stomp] - injectable STOMP client for tests
   */
  constructor(options = {}) {
    const cfg = options.http
      ? {
          baseUrl: options.http.origin,
          username: options.username ?? null,
          password: options.password ?? null,
          insecure: options.insecure ?? true,
          timeoutMs: options.timeoutMs ?? 30000,
        }
      : resolveProConfig(options)

    this.#http = options.http ?? new ProHttpClient({
      baseUrl: cfg.baseUrl,
      insecure: cfg.insecure,
      timeoutMs: cfg.timeoutMs,
    })
    this.#stomp = options.stomp ?? null
    this.#username = cfg.username
    this.#password = cfg.password
    this.#insecure = cfg.insecure
  }

  get origin() {
    return this.#http.origin
  }

  get user() {
    return this.#user
  }

  get authenticated() {
    return this.#authenticated
  }

  /**
   * Authenticate with eNSP Pro.
   *
   * Standalone offline eNSP Pro VMs grant an admin session via a passwordless
   * `GET /api/login?service=<origin>` redirect that sets `JSESSIONID` and
   * `csrfToken`. If `username` & `password` are supplied and passwordless login
   * does not authenticate, falls back to `POST /api/login`.
   */
  async login() {
    const loginPath = `/api/login?service=${encodeURIComponent(this.#http.origin)}`
    await this.#http.request({ path: loginPath, method: 'GET' })

    const info = await this.#tryGetUserInfo()
    if (info) {
      this.#authenticated = true
      this.#user = info
      return info
    }

    if (this.#username && this.#password) {
      await this.#http.request({
        path: '/api/login',
        method: 'POST',
        body: { username: this.#username, password: this.#password },
      })
      const postInfo = await this.#tryGetUserInfo()
      if (postInfo) {
        this.#authenticated = true
        this.#user = postInfo
        return postInfo
      }
    }

    throw new Error(
      `eNSP Pro authentication failed at ${this.#http.origin}. ` +
        'Standalone offline VMs authenticate via GET /api/login?service=<origin>; ' +
        'if this server requires credentials, pass username/password or set ENSP_PRO_USER / ENSP_PRO_PASSWORD.',
    )
  }

  async #tryGetUserInfo() {
    try {
      const res = await this.#http.api({ path: '/api/getUserInfo', method: 'GET' })
      if (res?.data && (res.data.userId !== undefined || res.data.username || res.data.projectId !== undefined)) {
        return res.data
      }
      return null
    } catch {
      return null
    }
  }

  /** Ensure we hold an active authenticated session. */
  async ensureAuth() {
    if (!this.#authenticated) await this.login()
    return this.#user
  }

  /**
   * Call an authenticated JSON API endpoint, automatically logging in once on
   * session expiration (`50010005` / `50070014`).
   */
  async api(options) {
    await this.ensureAuth()
    try {
      return await this.#http.api(options)
    } catch (err) {
      if (AUTH_EXPIRED_CODES.has(Number(err?.code))) {
        this.#authenticated = false
        await this.login()
        return this.#http.api(options)
      }
      throw err
    }
  }

  /** Refresh server session keepalive (throttled to at most once per 15s). */
  async keepAlive(force = false) {
    const now = Date.now()
    if (!force && now - this.#lastKeepAlive < 15000) return
    this.#lastKeepAlive = now
    try {
      await this.api({ path: '/api/keepalive', method: 'GET' })
    } catch {
      /* non-fatal */
    }
  }

  // ------------------------------------------------------------------- server

  /** Get eNSP Pro backend software version (e.g. `V100R003C10SPC101`). */
  async getVersion() {
    const res = await this.api({ path: '/service/ensp/stmVersion', method: 'GET' })
    return res?.data ?? null
  }

  /** Get currently authenticated user details (`userId`, `projectId`, `username`, ...). */
  async getUserInfo() {
    const res = await this.api({ path: '/api/getUserInfo', method: 'GET' })
    if (res?.data) this.#user = res.data
    return res?.data ?? null
  }

  /** Count of currently started devices across all sandboxes. */
  async getStartedDeviceNum() {
    const res = await this.api({ path: '/service/ensp/device/getStartedDeviceNum', method: 'GET' })
    return Number(res?.data ?? 0)
  }

  /** List imported device images (both native `imageType=0` and custom third-party `imageType=1`). */
  async listImportedImages() {
    const res = await this.api({ path: '/service/ensp/device-image/imported-images', method: 'GET' })
    return Array.isArray(res?.data) ? res.data : res?.data?.images ?? []
  }

  /** List available devices across the server (summary). */
  async getAvailableDevices() {
    const res = await this.api({ path: '/service/ensp/sandbox/getAvailableDevices', method: 'GET' })
    return res?.data ?? []
  }

  // ---------------------------------------------------------------- sandboxes

  /**
   * List sandboxes for the current project.
   * @param {{currentPage?: number, pageSize?: number, projectId?: number}} [options]
   */
  async listSandboxes({ currentPage = 1, pageSize = 50, projectId } = {}) {
    const user = await this.ensureAuth()
    const pid = Number(projectId ?? user?.projectId ?? 1)
    const res = await this.api({
      path: '/service/ensp/sandbox/getByPage',
      method: 'POST',
      body: {
        currentPage,
        pageSize,
        orderBy: 'createTime',
        orderDirection: 'descending',
        projectId: pid,
      },
    })
    return Array.isArray(res?.data) ? res.data : res?.data?.content ?? []
  }

  /** Find an existing sandbox by exact name (case-sensitive, then case-insensitive). */
  async findSandboxByName(name) {
    const list = await this.listSandboxes({ pageSize: 100 })
    return (
      list.find((s) => s.name === name) ??
      list.find((s) => String(s.name || '').toLowerCase() === String(name).toLowerCase()) ??
      null
    )
  }

  /**
   * Fetch full sandbox state including `devices` (with `deviceIfs`, `deviceState`,
   * `displayStatus`) and `links`.
   * @param {number|string} sandboxId
   */
  async getSandbox(sandboxId) {
    const res = await this.api({
      path: `/service/ensp/sandbox/getOneSandbox?sandboxId=${encodeURIComponent(sandboxId)}`,
      method: 'GET',
    })
    return res?.data ?? null
  }

  /**
   * Create a new normal sandbox (`type = 0`).
   *
   * @param {object} options
   * @param {string} options.name
   * @param {number} [options.maxVms=100]
   * @param {number} [options.keepTime=0]
   * @param {number} [options.isPublic=0]
   * @param {number} [options.type=0]
   * @param {number} [options.projectId]
   */
  async createSandbox({
    name,
    maxVms = 100,
    keepTime = 0,
    isPublic = 0,
    type = PRO_STATUS.SANDBOX_TYPE.NORMAL,
    projectId,
  }) {
    if (!name) throw new Error('sandbox name is required')
    const user = await this.ensureAuth()
    const pid = Number(projectId ?? user?.projectId ?? 1)
    const res = await this.api({
      path: '/service/ensp/sandbox/create',
      method: 'POST',
      body: {
        name,
        isPublic,
        maxVms,
        keepTime,
        projectId: pid,
        type,
      },
    })
    return res?.data
  }

  /**
   * Wait until a newly created sandbox reaches `status === READY (1)`.
   * @param {number|string} sandboxId
   * @param {{timeoutMs?: number, intervalMs?: number}} [options]
   */
  async waitForSandboxReady(sandboxId, { timeoutMs = 30000, intervalMs = 1000 } = {}) {
    const deadline = Date.now() + timeoutMs
    let last = null
    while (Date.now() < deadline) {
      last = await this.getSandbox(sandboxId)
      if (!last) throw new Error(`sandbox ${sandboxId} not found`)
      if (last.status === PRO_STATUS.TOPO.READY) return last
      if (last.status === PRO_STATUS.TOPO.CREATE_FAIL) {
        throw new Error(`sandbox ${sandboxId} entered CREATE_FAIL status`)
      }
      await sleep(intervalMs)
    }
    return last
  }

  /** Delete one or more sandboxes by ID. */
  async deleteSandboxes(sandboxIds) {
    const ids = (Array.isArray(sandboxIds) ? sandboxIds : [sandboxIds]).map(Number)
    if (!ids.length) return null
    const res = await this.api({
      path: '/service/ensp/sandbox/batchDeleteSandbox',
      method: 'POST',
      body: { sandboxIds: ids },
    })
    return res?.data ?? true
  }

  // ------------------------------------------------------------- device types

  /**
   * Fetch all device types (including third-party custom images like
   * `CUSTOM-IPS` and `CUSTOM-DDOS`) visible to `sandboxId`.
   *
   * When `sandboxId` is omitted, reuses the first existing sandbox (or `1`).
   * @param {number|string} [sandboxId]
   */
  async listDeviceTypes(sandboxId) {
    let sid = sandboxId
    if (sid === undefined || sid === null) {
      const boxes = await this.listSandboxes({ pageSize: 5 })
      sid = boxes[0]?.id ?? 1
    }
    const res = await this.api({
      path: `/service/ensp/device-type/all?sandboxId=${encodeURIComponent(sid)}`,
      method: 'GET',
    })
    const raw = res?.data?.devices ?? res?.data ?? []
    return Array.isArray(raw) ? raw : []
  }

  // ------------------------------------------------------------------ devices

  /**
   * Batch-create devices inside a sandbox.
   *
   * Automatically resolves each device's `model` (Classic alias, Pro code,
   * third-party `CUSTOM-IPS`/`CUSTOM-DDOS`, or numeric `deviceTypeId`) against
   * the live server catalog and populates `deviceIfs` from `ifAssembles`.
   *
   * @param {number|string} sandboxId
   * @param {Array<{name: string, model: string|number, positionX?: number, positionY?: number}>} specs
   * @param {Array<object>} [catalog] - optional pre-fetched device-type catalog
   */
  async createDevices(sandboxId, specs, catalog = null) {
    const sid = Number(sandboxId)
    const types = catalog ?? (await this.listDeviceTypes(sid))
    const devicesPayload = specs.map((spec) => {
      const dt = resolveProDeviceType(spec.model, types)
      const px = Number(spec.positionX ?? 0)
      const py = Number(spec.positionY ?? 0)
      return {
        id: null,
        name: spec.name,
        sandboxId: sid,
        deviceTypeId: dt.id,
        deviceType: dt,
        deviceIfs: buildDeviceInterfaces(dt),
        deviceState: PRO_STATUS.DEVICE.STOPPED,
        displayStatus: PRO_STATUS.DEVICE.DISPLAY_STOP,
        devicePosition: { positionX: px, positionY: py },
        namePosition: { positionX: px, positionY: Number((py + 0.04).toFixed(4)) },
      }
    })

    const res = await this.api({
      path: '/service/ensp/device/batchCreate',
      method: 'POST',
      body: { sandboxId: sid, devices: devicesPayload },
    })
    return res?.data
  }

  /** Delete devices from a sandbox. */
  async deleteDevices(sandboxId, deviceIds) {
    const ids = (Array.isArray(deviceIds) ? deviceIds : [deviceIds]).map(Number)
    if (!ids.length) return null
    const res = await this.api({
      path: '/service/ensp/device/batchDelete',
      method: 'POST',
      body: { sandboxId: Number(sandboxId), deviceIds: ids },
    })
    return res?.data ?? true
  }

  /** Start one or more devices in a sandbox. */
  async startDevices(sandboxId, deviceIds) {
    const ids = (Array.isArray(deviceIds) ? deviceIds : [deviceIds]).map(Number)
    if (!ids.length) return null
    const res = await this.api({
      path: '/service/ensp/device/batchStart',
      method: 'POST',
      body: { sandboxId: Number(sandboxId), deviceIds: ids },
    })
    return res?.data ?? true
  }

  /** Stop one or more devices in a sandbox. */
  async stopDevices(sandboxId, deviceIds) {
    const ids = (Array.isArray(deviceIds) ? deviceIds : [deviceIds]).map(Number)
    if (!ids.length) return null
    const res = await this.api({
      path: '/service/ensp/device/batchStop',
      method: 'POST',
      body: { sandboxId: Number(sandboxId), deviceIds: ids },
    })
    return res?.data ?? true
  }

  /** Reboot one or more devices in a sandbox. */
  async rebootDevices(sandboxId, deviceIds) {
    const ids = (Array.isArray(deviceIds) ? deviceIds : [deviceIds]).map(Number)
    if (!ids.length) return null
    const res = await this.api({
      path: '/service/ensp/device/batchReboot',
      method: 'POST',
      body: { sandboxId: Number(sandboxId), deviceIds: ids },
    })
    return res?.data ?? true
  }

  /**
   * Poll `getSandbox` until all specified devices reach a ready state
   * (`VM_READY` / `CONTAINER_READY`), or fail fast if any enters an error state.
   *
   * @param {number|string} sandboxId
   * @param {number[]} deviceIds
   * @param {{timeoutMs?: number, intervalMs?: number, onProgress?: Function}} [options]
   */
  async waitForDevicesRunning(sandboxId, deviceIds, { timeoutMs = 180000, intervalMs = 2000, onProgress } = {}) {
    const wanted = new Set(deviceIds.map(Number))
    const started = Date.now()
    let latest = []

    while (Date.now() - started < timeoutMs) {
      const sb = await this.getSandbox(sandboxId)
      const devices = (sb?.devices ?? []).filter((d) => wanted.has(Number(d.id)))
      latest = devices
      const ready = []
      const failed = []
      const pending = []

      for (const d of devices) {
        const st = Number(d.deviceState ?? d.status ?? -1)
        if (DEVICE_READY_STATES.has(st)) ready.push(d)
        else if (DEVICE_ERROR_STATES.has(st)) failed.push(d)
        else pending.push(d)
      }

      onProgress?.({
        phase: 'vm-poll',
        ready: ready.length,
        failed: failed.length,
        pending: pending.length,
        total: wanted.size,
        elapsedMs: Date.now() - started,
      })

      if (failed.length) {
        const names = failed.map((d) => `${d.name}(state=${d.deviceState ?? d.status})`).join(', ')
        throw new Error(`eNSP Pro device boot failed: ${names}`)
      }
      if (ready.length === wanted.size && wanted.size > 0) {
        return { ok: true, devices: ready, waitedMs: Date.now() - started }
      }
      await sleep(intervalMs)
    }

    const notReady = latest
      .filter((d) => !DEVICE_READY_STATES.has(Number(d.deviceState ?? d.status ?? -1)))
      .map((d) => `${d.name}(state=${d.deviceState ?? d.status})`)
    return {
      ok: false,
      devices: latest,
      notReady,
      waitedMs: Date.now() - started,
    }
  }

  // -------------------------------------------------------------------- links

  /**
   * Create a link between two device interfaces.
   *
   * @param {number|string} sandboxId
   * @param {{leftDeviceId: number, leftIfId: number, rightDeviceId: number, rightIfId: number, linkTypeId?: number}} link
   */
  async createLink(sandboxId, { leftDeviceId, leftIfId, rightDeviceId, rightIfId, linkTypeId = 1 }) {
    const res = await this.api({
      path: '/service/ensp/link/create',
      method: 'POST',
      body: {
        sandboxId: Number(sandboxId),
        leftDeviceId: Number(leftDeviceId),
        leftIfId: Number(leftIfId),
        rightDeviceId: Number(rightDeviceId),
        rightIfId: Number(rightIfId),
        linkTypeId: Number(linkTypeId),
      },
    })
    return res?.data
  }

  /** Delete one link by ID. */
  async deleteLink(linkId) {
    const res = await this.api({
      path: '/service/ensp/link/deleteLink',
      method: 'POST',
      body: { linkId: Number(linkId) },
    })
    return res?.data ?? true
  }

  /**
   * Wire links described by device names & interface names (or `"auto"`) against
   * a sandbox's current devices.
   *
   * @param {number|string} sandboxId
   * @param {Array<{a: string, aPort?: string, b: string, bPort?: string}>} linkSpecs
   */
  async wireLinks(sandboxId, linkSpecs) {
    const sb = await this.getSandbox(sandboxId)
    if (!sb) throw new Error(`sandbox ${sandboxId} not found`)
    const byName = new Map((sb.devices ?? []).map((d) => [d.name, d]))
    const usedIfIds = new Set()
    for (const existing of sb.links ?? []) {
      if (existing.leftIfId) usedIfIds.add(existing.leftIfId)
      if (existing.rightIfId) usedIfIds.add(existing.rightIfId)
    }

    const created = []
    for (const spec of linkSpecs) {
      const devA = byName.get(spec.a)
      const devB = byName.get(spec.b)
      if (!devA) throw new Error(`link references unknown device "${spec.a}" in sandbox ${sandboxId}`)
      if (!devB) throw new Error(`link references unknown device "${spec.b}" in sandbox ${sandboxId}`)
      const ifA = resolveDeviceInterface(devA, spec.aPort ?? 'auto', usedIfIds)
      usedIfIds.add(ifA.id)
      const ifB = resolveDeviceInterface(devB, spec.bPort ?? 'auto', usedIfIds)
      usedIfIds.add(ifB.id)
      const res = await this.createLink(sandboxId, {
        leftDeviceId: devA.id,
        leftIfId: ifA.id,
        rightDeviceId: devB.id,
        rightIfId: ifB.id,
      })
      created.push({
        id: res?.id ?? null,
        a: devA.name,
        aPort: ifA.name,
        b: devB.name,
        bPort: ifB.name,
      })
    }
    return created
  }

  // ------------------------------------------------------- device properties

  /** Fetch configurable property map for an endpoint/PC/Cloud device. */
  async getDeviceProperties(deviceId) {
    const res = await this.api({
      path: `/service/ensp/device/property/refreshAttrs?deviceId=${encodeURIComponent(deviceId)}`,
      method: 'GET',
    })
    return res?.data ?? null
  }

  /** Update configurable attributes for a device (e.g. PC IP / mask / gateway). */
  async updateDeviceProperties(deviceId, config) {
    const res = await this.api({
      path: `/service/ensp/device/property/updateAttrs?deviceId=${encodeURIComponent(deviceId)}`,
      method: 'POST',
      body: config,
    })
    return res?.data ?? null
  }

  // --------------------------------------------------------- STOMP & Console

  /** Ensure a shared STOMP connection is open against `/web.socket`. */
  async ensureStomp({ timeoutMs = 15000 } = {}) {
    await this.ensureAuth()
    if (this.#stomp?.connected) return this.#stomp
    if (this.#stompConnectPromise) return this.#stompConnectPromise

    this.#stompConnectPromise = (async () => {
      const attempt = async () => {
        const stomp = new ProStompClient()
        const headers = {}
        const cookie = this.#http.cookies.header()
        if (cookie) headers.Cookie = cookie
        const csrf = this.#http.csrfToken
        if (csrf) headers['X-CSRF-TOKEN'] = csrf
        await stomp.connect({
          origin: this.#http.origin,
          endpoint: '/web.socket',
          headers,
          insecure: this.#insecure,
          timeoutMs,
        })
        return stomp
      }

      let stomp
      try {
        stomp = await attempt()
      } catch (err) {
        if (/WebSocket upgrade failed:\s*HTTP\/1\.[01]\s+(?:200|302|401|403)\b/i.test(err?.message || '')) {
          this.#authenticated = false
          await this.login()
          stomp = await attempt()
        } else {
          throw err
        }
      }
      this.#stomp = stomp
      // Prevent unhandled EventEmitter 'error' crashes if broker emits an async ERROR frame
      stomp.on('error', () => {
        if (this.#stomp === stomp) this.#stomp = null
      })
      stomp.on('close', () => {
        if (this.#stomp === stomp) this.#stomp = null
      })
      return stomp
    })()

    try {
      return await this.#stompConnectPromise
    } finally {
      this.#stompConnectPromise = null
    }
  }

  /**
   * Open an interactive {@link import('../console.mjs').ConsoleSession} to one
   * running device in a sandbox.
   *
   * @param {object} options
   * @param {number|string} options.sandboxId
   * @param {number|string} options.deviceId
   * @param {string} [options.label]
   * @param {{username?: string, password?: string, newPassword?: string, changePassword?: boolean}} [options.auth]
   * @param {number} [options.timeoutMs=15000]
   */
  async openConsole({ sandboxId, deviceId, label, auth, shell = 'vrp', timeoutMs = 15000 }) {
    const stomp = await this.ensureStomp({ timeoutMs })
    return openProConsole({
      stomp,
      sandboxId,
      deviceId,
      label,
      auth,
      shell,
      onActivity: () => {
        this.keepAlive().catch(() => {})
      },
    })
  }

  /**
   * Probe a running eNSP Pro device console until VRP (or Linux bash on PCs)
   * answers with a prompt.
   *
   * @param {object} options
   * @param {number|string} options.sandboxId
   * @param {number|string} options.deviceId
   * @param {string} [options.label]
   * @param {object} [options.auth]
   * @param {'vrp'|'bash'} [options.shell='vrp']
   * @param {number} [options.timeoutMs=120000]
   * @param {number} [options.intervalMs=4000]
   */
  async waitForConsoleReady({ sandboxId, deviceId, label, auth, shell = 'vrp', timeoutMs = 120000, intervalMs = 4000 }) {
    const started = Date.now()
    let lastError = null

    while (Date.now() - started < timeoutMs) {
      let session
      try {
        session = await this.openConsole({ sandboxId, deviceId, label, auth, shell })
        const slice = Math.min(18000, Math.max(4000, timeoutMs - (Date.now() - started)))
        const prompt = await session.prime(slice)
        if (prompt) {
          return { ready: true, prompt, shell: session.shell, waitedMs: Date.now() - started, error: null }
        }
      } catch (err) {
        lastError = err.message
      } finally {
        session?.close()
      }

      const remaining = timeoutMs - (Date.now() - started)
      if (remaining <= 0) break
      await sleep(Math.min(intervalMs, remaining))
    }

    return {
      ready: false,
      prompt: null,
      shell,
      waitedMs: Date.now() - started,
      error: lastError || 'console did not present a CLI prompt before timeout',
    }
  }

  /** Helper: classify whether a sandbox device object has an interactive CLI console. */
  static deviceHasConsole(device) {
    return classifyDeviceType(device?.deviceType ?? device).hasConsole
  }

  /** Helper: check if a device type from catalog is available. */
  static isAvailable(deviceType) {
    return isDeviceTypeAvailable(deviceType)
  }

  /** Close STOMP socket and pooled HTTPS connections. */
  close() {
    try {
      this.#stomp?.close()
    } catch {
      /* ignore */
    }
    this.#stomp = null
    this.#http.close()
  }
}
