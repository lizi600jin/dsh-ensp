/**
 * Deterministic unit & integration tests for the eNSP Pro adapter:
 *   - HTTP client + cookie jar + CSRF + auto-reauth
 *   - RFC 6455 WebSocket frame codec
 *   - STOMP 1.2 frame codec & SockJS/raw WS client
 *   - ProConsoleStream + ConsoleSession (VRP8 [~host]/[*host] + auto-commit + USG/IPS/DDoS login)
 *   - Live-catalog model aliasing (including third-party CUSTOM-IPS & CUSTOM-DDOS) & interface matching
 *   - Full end-to-end proRunLab workflow including Word (.docx) delivery report generation
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { ConsoleSession, hostnameOf, isBashError, parseIfconfigOutput, viewOf } from '../src/core/console.mjs'
import { docxText, isZip } from '../src/core/ooxml.mjs'
import { pushConfig } from '../src/core/provision.mjs'
import {
  CookieJar,
  EnspProClient,
  PRO_STATUS,
  PRO_VERIFY_PRESETS,
  ProConsoleStream,
  ProHttpClient,
  ProStompClient,
  buildDeviceInterfaces,
  buildStompFrame,
  classifyDeviceType,
  computeProPositions,
  decodeFrame,
  diagnoseSyntaxMismatch,
  encodeFrame,
  extractDeviceInterfaceNames,
  normaliseBaseUrl,
  normaliseBashCommand,
  normaliseInterfaceName,
  openProConsole,
  parseStompFrame,
  proApplyConfigs,
  proDeployTopology,
  proDoctor,
  proRunLab,
  proStartDevices,
  proVerifyLab,
  proWriteReport,
  resolveDeviceInterface,
  resolveProDeviceType,
  rewriteScriptInterfaces,
} from '../src/core/pro/index.mjs'

/** Snapshot matching a real offline eNSP Pro catalog with third-party IPS & AntiDDoS. */
const SAMPLE_CATALOG = [
  {
    id: 4,
    name: 'ENSP-CE',
    displayName: 'CE',
    superDeviceType: { id: 1, name: 'switch' },
    available: true,
    startupCpu: 1.0,
    startupRam: 1.7,
    ifAssembles: [
      { id: 117, ifType: { id: 4, name: 'MEth' }, ifNumber: 1, ifSlotId: 0, ifPicId: 0, ifPortStart: 0 },
      { id: 7, ifType: { id: 2, name: 'GE' }, ifNumber: 10, ifSlotId: 1, ifPicId: 0, ifPortStart: 1 },
    ],
  },
  {
    id: 111,
    name: 'ENSP-LSW',
    displayName: 'S',
    superDeviceType: { id: 1, name: 'switch' },
    available: true,
    startupCpu: 1.0,
    startupRam: 1.7,
    ifAssembles: [
      { id: 118, ifType: { id: 4, name: 'MEth' }, ifNumber: 1, ifSlotId: 0, ifPicId: 0, ifPortStart: 0 },
      { id: 111, ifType: { id: 2, name: 'GE' }, ifNumber: 10, ifSlotId: 1, ifPicId: 0, ifPortStart: 1 },
    ],
  },
  {
    id: 25,
    name: 'ENSP-AR',
    displayName: 'AR',
    superDeviceType: { id: 2, name: 'route' },
    available: true,
    startupCpu: 1.0,
    startupRam: 1.7,
    ifAssembles: [
      { id: 120, ifType: { id: 4, name: 'MEth' }, ifNumber: 1, ifSlotId: 0, ifPicId: 0, ifPortStart: 0 },
      { id: 33, ifType: { id: 2, name: 'GE' }, ifNumber: 10, ifSlotId: 0, ifPicId: 0, ifPortStart: 0 },
    ],
  },
  {
    id: 15,
    name: 'ENSP-USG',
    displayName: 'USG',
    superDeviceType: { id: 4, name: 'firewall' },
    available: true,
    startupCpu: 1.5,
    startupRam: 2.6,
    ifAssembles: [
      { id: 121, ifType: { id: 4, name: 'MEth' }, ifNumber: 1, ifSlotId: 0, ifPicId: 0, ifPortStart: 0 },
      { id: 30, ifType: { id: 2, name: 'GE' }, ifNumber: 10, ifSlotId: 0, ifPicId: 0, ifPortStart: 0 },
    ],
  },
  {
    id: 16,
    name: 'ENSP-DDOS',
    displayName: 'AntiDDoS',
    superDeviceType: { id: 4, name: 'firewall' },
    available: false,
    ifAssembles: [],
  },
  {
    id: 17,
    name: 'ENSP-IPS',
    displayName: 'IPS',
    superDeviceType: { id: 4, name: 'firewall' },
    available: false,
    ifAssembles: [],
  },
  {
    id: 26,
    name: 'PC-CLIENT',
    displayName: 'PC-CLIENT',
    superDeviceType: { id: 5, name: 'terminate' },
    available: true,
    isSet: true,
    ifAssembles: [{ id: 36, ifType: { id: 2, name: 'GE' }, ifNumber: 1, ifSlotId: 1, ifPicId: 0, ifPortStart: 0 }],
  },
  {
    id: 117,
    name: 'CUSTOM-IPS',
    displayName: 'IPS',
    superDeviceType: { id: 6, name: 'others' },
    available: true,
    startupCpu: 2.0,
    startupRam: 1.0,
    ifAssembles: [{ id: 133, ifType: { id: 2, name: 'GE' }, ifNumber: 4, ifSlotId: 0, ifPicId: 0, ifPortStart: 0 }],
  },
  {
    id: 118,
    name: 'CUSTOM-DDOS',
    displayName: 'DDOS',
    superDeviceType: { id: 6, name: 'others' },
    available: true,
    startupCpu: 2.0,
    startupRam: 2.0,
    ifAssembles: [{ id: 134, ifType: { id: 2, name: 'GE' }, ifNumber: 4, ifSlotId: 0, ifPicId: 0, ifPortStart: 0 }],
  },
]

// ---------------------------------------------------------------------------
// HTTP + CookieJar + WebSocket + STOMP tests
// ---------------------------------------------------------------------------

test('CookieJar and ProHttpClient persist cookies across redirects and forward X-CSRF-TOKEN', async () => {
  const jar = new CookieJar()
  jar.ingest(['JSESSIONID=abc123; Path=/; HttpOnly', 'csrfToken=deadbeef; Path=/'])
  assert.equal(jar.get('JSESSIONID'), 'abc123')
  assert.equal(jar.get('csrfToken'), 'deadbeef')
  assert.match(jar.header(), /JSESSIONID=abc123/)
  assert.equal(normaliseBaseUrl('https://10.0.0.1:8443///'), 'https://10.0.0.1:8443')

  let seenCookie = ''
  let seenCsrf = ''
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/api/login')) {
      res.writeHead(302, {
        Location: '/',
        'Set-Cookie': ['JSESSIONID=sess-99; Path=/', 'csrfToken=tok-77; Path=/'],
      })
      res.end()
      return
    }
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end('ok')
      return
    }
    if (req.url === '/api/getUserInfo') {
      seenCookie = req.headers.cookie || ''
      seenCsrf = req.headers['x-csrf-token'] || ''
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code: 0, data: { userId: 1, username: 'admin', projectId: 1 } }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const httpClient = new ProHttpClient({ baseUrl: `http://127.0.0.1:${port}` })
  try {
    const client = new EnspProClient({ http: httpClient })
    const user = await client.login()
    assert.equal(user.userId, 1)
    assert.match(seenCookie, /JSESSIONID=sess-99/)
    assert.equal(seenCsrf, 'tok-77')
  } finally {
    httpClient.close()
    await new Promise((r) => server.close(r))
  }
})

test('WebSocket RFC 6455 frame codec round-trips short and extended masked frames', () => {
  const short = encodeFrame(0x1, Buffer.from('hello stomp'))
  const decShort = decodeFrame(short)
  assert.ok(decShort)
  assert.equal(decShort.fin, true)
  assert.equal(decShort.opcode, 0x1)
  assert.equal(decShort.payload.toString('utf8'), 'hello stomp')
  assert.equal(decShort.bytesConsumed, short.length)

  const mediumText = 'A'.repeat(1024)
  const med = encodeFrame(0x1, Buffer.from(mediumText))
  const decMed = decodeFrame(med)
  assert.ok(decMed)
  assert.equal(decMed.payload.toString('utf8'), mediumText)
})

test('STOMP 1.2 frame codec and ProStompClient handle SockJS framing and multiplexed subscriptions', async () => {
  const frame = buildStompFrame('SEND', { destination: '/app/console/message/1/2' }, 'display version\r')
  const parsed = parseStompFrame(frame)
  assert.equal(parsed.command, 'SEND')
  assert.equal(parsed.headers.destination, '/app/console/message/1/2')
  assert.equal(parsed.body, 'display version\r')

  // Fake SockJS WebSocket
  class FakeSockJsWs extends EventEmitter {
    sent = []
    send(raw) {
      this.sent.push(raw)
      const [inner] = JSON.parse(raw)
      if (inner.startsWith('CONNECT')) {
        const connected = buildStompFrame('CONNECTED', { version: '1.2' })
        setImmediate(() => this.emit('message', 'a' + JSON.stringify([connected])))
      }
    }
    close() {
      this.emit('close', 1000, '')
    }
  }

  const fakeWs = new FakeSockJsWs()
  const stomp = new ProStompClient()
  const connectPromise = stomp.connect({ origin: 'https://127.0.0.1:8443', useSockJs: true, ws: fakeWs })
  // SockJS opens with 'o'
  setImmediate(() => fakeWs.emit('message', 'o'))
  await connectPromise
  assert.equal(stomp.connected, true)

  const received = []
  stomp.subscribe('/user/topic/console/message/1/2', (body) => received.push(body))
  const msgFrame = buildStompFrame(
    'MESSAGE',
    { destination: '/user/topic/console/message/1/2', subscription: 'sub-1' },
    '<Huawei>',
  )
  fakeWs.emit('message', 'a' + JSON.stringify([msgFrame]))
  assert.deepEqual(received, ['<Huawei>'])
  stomp.close()
})

// ---------------------------------------------------------------------------
// VRP8 + USG / IPS / AntiDDoS ConsoleSession tests
// ---------------------------------------------------------------------------

test('ConsoleSession handles VRP8 [~host]/[*host] prompts, auto-commit, and USG/IPS login banners', async () => {
  assert.equal(viewOf('[~HUAWEI]', 'HUAWEI'), 'system')
  assert.equal(viewOf('[*HUAWEI]', 'HUAWEI'), 'system')
  assert.equal(viewOf('[*HUAWEI-GigabitEthernet1/0/0]', 'HUAWEI'), 'sub')
  assert.equal(hostnameOf('[~CE1]'), 'CE1')
  assert.equal(hostnameOf('[*CE1-Vlanif10]'), 'CE1')

  // Simulate a firewall/IPS console that asks Username -> Password -> Change now? [Y/N] -> <IPS> -> [~IPS] -> [*IPS] -> commit
  class FakeProStomp extends EventEmitter {
    connected = true
    subs = new Map()
    step = 'login_banner'
    committed = false
    subscribe(dest, cb) {
      this.subs.set(dest, cb)
      return () => this.subs.delete(dest)
    }
    publish(dest, body) {
      const replyDest = '/user/topic/console/message/1/117'
      const sendOut = (text) => setImmediate(() => this.subs.get(replyDest)?.(text))
      if (dest === '/app/console/connect/1/117') return
      if (dest !== '/app/console/message/1/117') return
      const cmd = String(body).replace(/\r$/, '')
      if (this.step === 'login_banner') {
        this.step = 'user'
        sendOut('\r\nUsername:')
      } else if (this.step === 'user' && cmd === 'admin') {
        this.step = 'pass'
        sendOut('admin\r\nPassword:')
      } else if (this.step === 'pass' && cmd === 'Admin@123') {
        this.step = 'change_pw'
        sendOut('\r\nThe password needs to be changed. Change now? [Y/N]:')
      } else if (this.step === 'change_pw' && /^n$/i.test(cmd)) {
        this.step = 'cli'
        sendOut('N\r\n<IPS1>')
      } else if (this.step === 'cli') {
        if (cmd === 'screen-length 0 temporary') sendOut(`${cmd}\r\n<IPS1>`)
        else if (cmd === 'system-view') sendOut(`${cmd}\r\nEnter system view.\r\n[~IPS1]`)
        else if (cmd === 'sysname SEC-IPS') sendOut(`${cmd}\r\n[*SEC-IPS]`)
        else if (cmd === 'commit') {
          this.committed = true
          sendOut(`${cmd}\r\n[~SEC-IPS]`)
        } else sendOut(`${cmd}\r\n[*SEC-IPS]`)
      }
    }
  }

  const stomp = new FakeProStomp()
  const result = await pushConfig({
    device: 'IPS1',
    port: 117,
    script: 'sysname SEC-IPS\n',
    autoCommit: true,
    openSession: async () =>
      openProConsole({
        stomp,
        sandboxId: 1,
        deviceId: 117,
        label: 'IPS1',
        auth: { username: 'admin', password: 'Admin@123', changePassword: false },
      }),
  })
  assert.equal(result.ok, true, `expected ok, got ${JSON.stringify(result.failedAt)}`)
  assert.equal(stomp.committed, true, 'VRP8 uncommitted [*host] prompt should trigger auto-commit')
})

test('ConsoleSession handles eNSP Pro first-boot Enter Password / Confirm Password banner', async () => {
  class FakeFirstBootSocket extends EventEmitter {
    stage = 0
    setEncoding() {}
    destroy() {}
    write(chunk) {
      const cmd = String(chunk).replace(/\r$/, '')
      if (this.stage === 0) {
        this.stage = 1
        setImmediate(() => this.emit('data', '\r\nUser interface con0 is available\r\n\r\nPlease Press ENTER.\r\n'))
      } else if (this.stage === 1) {
        this.stage = 2
        setImmediate(() =>
          this.emit('data', '\r\nPlease configure the login password (8-16)\r\nEnter Password:'),
        )
      } else if (this.stage === 2) {
        assert.ok(cmd.length >= 8 && cmd.length <= 16, `password length must be 8-16, got ${cmd.length}`)
        this.stage = 3
        setImmediate(() => this.emit('data', '\r\nConfirm Password:'))
      } else if (this.stage === 3) {
        this.stage = 4
        setImmediate(() => this.emit('data', '\r\n<HUAWEI>'))
      }
    }
  }
  const session = new ConsoleSession(new FakeFirstBootSocket(), 'AR-1')
  const prompt = await session.prime(10000)
  assert.equal(prompt, '<HUAWEI>')
  assert.equal(session.hostname, 'HUAWEI')
  session.close()
})

// ---------------------------------------------------------------------------
// Catalog aliasing & interface resolution tests (incl. third-party IPS/DDoS)
// ---------------------------------------------------------------------------

test('resolveProDeviceType resolves Classic aliases and prefers available third-party CUSTOM-IPS / CUSTOM-DDOS', () => {
  const ips = resolveProDeviceType('IPS', SAMPLE_CATALOG)
  assert.equal(ips.id, 117)
  assert.equal(ips.name, 'CUSTOM-IPS')
  assert.equal(classifyDeviceType(ips).category, 'ips')
  assert.equal(classifyDeviceType(ips).isCustom, true)

  const ddos = resolveProDeviceType('AntiDDoS', SAMPLE_CATALOG)
  assert.equal(ddos.id, 118)
  assert.equal(ddos.name, 'CUSTOM-DDOS')
  assert.equal(classifyDeviceType(ddos).category, 'antiddos')
  assert.equal(classifyDeviceType(ddos).isCustom, true)

  assert.equal(resolveProDeviceType('AR2220', SAMPLE_CATALOG).name, 'ENSP-AR')
  assert.equal(resolveProDeviceType('S5700', SAMPLE_CATALOG).name, 'ENSP-LSW')
  assert.equal(resolveProDeviceType('USG6000V', SAMPLE_CATALOG).name, 'ENSP-USG')
  assert.equal(resolveProDeviceType('PC', SAMPLE_CATALOG).name, 'PC-CLIENT')

  const ipsIfs = buildDeviceInterfaces(ips)
  assert.deepEqual(
    ipsIfs.map((i) => i.name),
    ['GE0/0/0', 'GE0/0/1', 'GE0/0/2', 'GE0/0/3'],
  )

  const lswIfs = buildDeviceInterfaces(resolveProDeviceType('S5700', SAMPLE_CATALOG))
  assert.equal(lswIfs[0].name, 'GE1/0/1') // sorted by ifAssemble.id (111 < 118)

  assert.equal(normaliseInterfaceName('GigabitEthernet0/0/1'), 'ge0/0/1')

  const dev = {
    name: 'R1',
    deviceIfs: [
      { id: 10, name: 'MEth0/0/0', serialId: 0 },
      { id: 11, name: 'GE0/0/0', serialId: 1 },
      { id: 12, name: 'GE0/0/1', serialId: 2 },
    ],
  }
  const used = new Set()
  const i0 = resolveDeviceInterface(dev, 'GigabitEthernet0/0/0', used)
  assert.equal(i0.id, 11)
  used.add(i0.id)
  const iAuto = resolveDeviceInterface(dev, 'auto', used)
  assert.equal(iAuto.id, 12, 'auto should skip MEth and already-used GE0/0/0')

  const pos = computeProPositions([
    { name: 'A', x: 100, y: 100 },
    { name: 'B', x: 500, y: 300 },
  ])
  assert.ok(pos.get('A').positionX < pos.get('B').positionX)
  assert.ok(Math.abs(pos.get('A').positionX) <= 0.5)
})

// ---------------------------------------------------------------------------
// End-to-end proRunLab workflow test (deploy -> start -> apply -> verify -> backup -> docx)
// ---------------------------------------------------------------------------

test('proRunLab runs full automated Pro workflow including third-party IPS and writes valid .docx report', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-pro-e2e-'))
  try {
    // In-memory mock eNSP Pro server + STOMP console
    const state = {
      sandbox: null,
      nextDevId: 10,
      nextIfId: 100,
      links: [],
      running: false,
      appliedCmds: new Map(),
    }

    const fakeStomp = new (class extends EventEmitter {
      connected = true
      subs = new Map()
      subscribe(dest, cb) {
        this.subs.set(dest, cb)
        return () => this.subs.delete(dest)
      }
      publish(dest, body) {
        const m = /^\/app\/console\/(connect|message)\/(\d+)\/(\d+)$/.exec(dest)
        if (!m) return
        const [, kind, sid, did] = m
        const dev = state.sandbox?.devices.find((d) => String(d.id) === did)
        const name = dev?.name || 'Huawei'
        const outDest = `/user/topic/console/message/${sid}/${did}`
        const sendOut = (txt) => setImmediate(() => this.subs.get(outDest)?.(txt))
        if (kind === 'connect') return
        const cmd = String(body).replace(/\r$/, '')
        if (!state.appliedCmds.has(name)) state.appliedCmds.set(name, [])
        if (cmd === '') {
          sendOut(`\r\n<${name}>`)
        } else if (cmd === 'screen-length 0 temporary') {
          sendOut(`${cmd}\r\n<${name}>`)
        } else if (cmd === 'system-view') {
          sendOut(`${cmd}\r\n[${name}]`)
        } else if (cmd === 'return') {
          sendOut(`${cmd}\r\n<${name}>`)
        } else if (cmd === 'display current-configuration') {
          const lines = state.appliedCmds.get(name) || []
          sendOut(`${cmd}\r\n#\r\nsysname ${name}\r\n${lines.join('\r\n')}\r\n#\r\nreturn\r\n<${name}>`)
        } else if (cmd === 'display ip interface brief') {
          sendOut(`${cmd}\r\nInterface  IP Address/Mask  Physical  Protocol\r\nGE0/0/0    10.0.0.1/24      up        up\r\n<${name}>`)
        } else {
          state.appliedCmds.get(name).push(cmd)
          sendOut(`${cmd}\r\n[${name}]`)
        }
      }
      close() {}
    })()

    const mockClient = {
      origin: 'https://mock-pro.local:8443',
      login: async () => ({ userId: 1, username: 'admin', projectId: 1 }),
      ensureAuth: async () => ({ userId: 1, username: 'admin', projectId: 1 }),
      getVersion: async () => 'V100R003C10SPC101',
      getStartedDeviceNum: async () => (state.running ? state.sandbox?.devices.length ?? 0 : 0),
      listSandboxes: async () => (state.sandbox ? [state.sandbox] : []),
      findSandboxByName: async (name) => (state.sandbox?.name === name ? state.sandbox : null),
      listDeviceTypes: async () => SAMPLE_CATALOG,
      ensureStomp: async () => fakeStomp,
      createSandbox: async ({ name }) => {
        state.sandbox = { id: 42, name, status: PRO_STATUS.TOPO.READY, devices: [], links: [] }
        return state.sandbox
      },
      waitForSandboxReady: async () => state.sandbox,
      createDevices: async (sid, specs) => {
        for (const s of specs) {
          const dt = resolveProDeviceType(s.model, SAMPLE_CATALOG)
          const devId = state.nextDevId++
          const ifs = buildDeviceInterfaces(dt).map((i) => ({ ...i, id: state.nextIfId++ }))
          state.sandbox.devices.push({
            id: devId,
            name: s.name,
            deviceTypeId: dt.id,
            deviceType: dt,
            deviceIfs: ifs,
            deviceState: PRO_STATUS.DEVICE.STOPPED,
          })
        }
      },
      getSandbox: async () => state.sandbox,
      wireLinks: async (sid, linkSpecs) => {
        const out = []
        for (const l of linkSpecs) {
          const da = state.sandbox.devices.find((d) => d.name === l.a)
          const db = state.sandbox.devices.find((d) => d.name === l.b)
          const ia = resolveDeviceInterface(da, l.aPort)
          const ib = resolveDeviceInterface(db, l.bPort)
          state.sandbox.links.push({ id: out.length + 1, leftDeviceId: da.id, leftIfId: ia.id, rightDeviceId: db.id, rightIfId: ib.id })
          out.push({ id: out.length + 1, a: da.name, aPort: ia.name, b: db.name, bPort: ib.name })
        }
        return out
      },
      startDevices: async () => {
        state.running = true
        for (const d of state.sandbox.devices) d.deviceState = PRO_STATUS.DEVICE.VM_READY
      },
      waitForDevicesRunning: async () => ({ ok: true, devices: state.sandbox.devices, waitedMs: 100 }),
      waitForConsoleReady: async ({ deviceId }) => {
        const dev = state.sandbox.devices.find((d) => d.id === deviceId)
        return { ready: true, prompt: `<${dev.name}>`, waitedMs: 50, error: null }
      },
      openConsole: async ({ sandboxId, deviceId, label, auth }) =>
        openProConsole({ stomp: fakeStomp, sandboxId, deviceId, label, auth }),
      close: () => {},
    }

    const reportPath = path.join(dir, 'ips-lab-report.docx')
    const backupDir = path.join(dir, 'backups')

    const res = await proRunLab({
      client: mockClient,
      name: 'sec-ips-lab',
      devices: [
        { name: 'R1', model: 'AR2220' },
        { name: 'IPS1', model: 'IPS' },
        { name: 'DDOS1', model: 'AntiDDoS' },
      ],
      links: [
        { a: 'R1', aPort: 'GigabitEthernet0/0/0', b: 'IPS1', bPort: 'GE0/0/0' },
        { a: 'IPS1', aPort: 'GE0/0/1', b: 'DDOS1', bPort: 'GE0/0/0' },
      ],
      configs: [
        { device: 'R1', script: 'interface GigabitEthernet0/0/0\n ip address 10.0.0.1 24\n quit' },
        { device: 'IPS1', script: 'interface GigabitEthernet0/0/0\n description to-R1\n quit' },
      ],
      checks: [
        { id: 'r1-if-up', device: 'R1', command: 'display ip interface brief', contains: '10.0.0.1/24' },
      ],
      backupDir,
      reportOut: reportPath,
      reportTitle: 'eNSP Pro IPS + AntiDDoS 自动化安全实验',
    })

    assert.equal(res.ok, true, `expected proRunLab ok, got failedPhase=${res.failedPhase}: ${res.error}`)
    assert.equal(res.sandboxId, 42)
    assert.equal(res.phases.deploy.devices.length, 3)
    assert.equal(res.phases.deploy.devices.find((d) => d.name === 'IPS1').proModel, 'CUSTOM-IPS')
    assert.equal(res.phases.deploy.devices.find((d) => d.name === 'DDOS1').proModel, 'CUSTOM-DDOS')
    assert.equal(res.phases.verify.ok, true)
    assert.equal(res.phases.backup.captured, 3)
    assert.ok(existsSync(path.join(backupDir, 'R1.cfg')))
    assert.ok(existsSync(path.join(backupDir, 'IPS1.cfg')))
    assert.ok(existsSync(reportPath))

    const docxBuf = readFileSync(reportPath)
    assert.equal(isZip(docxBuf), true)
    const text = docxText(docxBuf)
    assert.match(text, /IPS \+ AntiDDoS/)
    assert.match(text, /CUSTOM-IPS/)
    assert.match(text, /CUSTOM-DDOS/)
    assert.match(text, /10\.0\.0\.1\/24/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// P0 & P1 Field-Tested Fixes: YunShan OS interface rewrite, PC bash errors,
// skipped config files, dry-run, in-place replace, capabilities, presets,
// proactive URL prompt, Mermaid + auto-inferred addressing in docx report
// ---------------------------------------------------------------------------

test('P0-1: extractDeviceInterfaceNames and rewriteScriptInterfaces rewrite YunShan OS GigabitEthernet -> GE cleanly', () => {
  const liveCfg = [
    'interface MEth0/0/0',
    'interface GE1/0/1',
    'interface GE1/0/2',
    'interface Vlanif10',
  ].join('\n')
  const discovered = extractDeviceInterfaceNames(liveCfg)
  assert.deepEqual(discovered, ['MEth0/0/0', 'GE1/0/1', 'GE1/0/2', 'Vlanif10'])

  const script = [
    'sysname ACC1',
    'vlan batch 10 20',
    'interface GigabitEthernet1/0/1',
    ' port link-type access',
    ' port default vlan 10',
    ' quit',
    'interface GigabitEthernet1/0/2.10',
    ' quit',
    'interface Vlanif10',
    ' ip address 192.168.10.254 24',
    ' quit',
    'interface LoopBack0',
    ' ip address 1.1.1.1 32',
    ' quit',
  ].join('\n')

  const { script: out, rewrites } = rewriteScriptInterfaces(script, discovered, { osHint: 'YunShan OS' })
  assert.match(out, /interface GE1\/0\/1\b/)
  assert.match(out, /interface GE1\/0\/2\.10\b/)
  assert.match(out, /interface Vlanif10\b/)
  assert.match(out, /interface LoopBack0\b/)
  assert.equal(rewrites.length, 2)
  assert.match(rewrites[0].note, /rewrote GigabitEthernet1\/0\/1 to GE1\/0\/1 \(YunShan OS\)/)
})

test('P0-2: Linux bash ConsoleSession catches command-not-found as ok=false, parses Pro ifconfig, and guards bare ping', async () => {
  assert.equal(isBashError('bash: ipconfig: command not found\n'), true)
  assert.equal(isBashError('sh: route: not found\n'), true)
  assert.equal(isBashError('Cannot find device "eth9"\n'), true)
  assert.equal(isBashError('64 bytes from 192.168.10.2: seq=0 ttl=63 time=1.2 ms'), false)

  const proIfcfg = [
    'eth0      Link encap:Ethernet  HWaddr 2E:EC:EC:E7:CE:7C',
    '          IPv4 address......................:  192.168.10.1',
    '          Subnet mask.......................:  255.255.255.0',
    '          Gateway...........................:  192.168.10.254',
  ].join('\n')
  assert.deepEqual(parseIfconfigOutput(proIfcfg), {
    ip: '192.168.10.1',
    mask: '255.255.255.0',
    gateway: '192.168.10.254',
    mac: '2E:EC:EC:E7:CE:7C',
  })

  const pingGuard = normaliseBashCommand('ping 192.168.20.1')
  assert.equal(pingGuard.rewritten, true)
  assert.equal(pingGuard.command, 'ping -c 4 192.168.20.1')
  assert.equal(normaliseBashCommand('ping -c 2 192.168.20.1').rewritten, false)

  class FakeBashSocket extends EventEmitter {
    setEncoding() {}
    destroy() {}
    write(chunk) {
      const cmd = String(chunk).replace(/\r$/, '')
      if (cmd === '') {
        setImmediate(() => this.emit('data', '\r\nroot@PC1:~# '))
      } else if (cmd === 'ipconfig') {
        setImmediate(() => this.emit('data', 'ipconfig\r\nbash: ipconfig: command not found\r\nroot@PC1:~# '))
      } else if (cmd === 'ifconfig eth0') {
        setImmediate(() => this.emit('data', `ifconfig eth0\r\n${proIfcfg}\r\nroot@PC1:~# `))
      }
    }
  }

  const bashSession = new ConsoleSession(new FakeBashSocket(), 'PC1', { shell: 'bash' })
  await bashSession.prepare()
  const bad = await bashSession.exec('ipconfig')
  assert.equal(bad.ok, false, 'bash command not found must never report ok=true')
  assert.equal(bad.shell, 'bash')
  assert.match(bad.error, /command not found/i)

  const good = await bashSession.exec('ifconfig eth0')
  assert.equal(good.ok, true)
  assert.equal(good.shell, 'bash')
  assert.equal(parseIfconfigOutput(good.output).ip, '192.168.10.1')
  bashSession.close()
})

test('P0-3 & P1-6: proApplyConfigs reports skipped configDir files and ENSP-CE syntax mismatch hints', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-pro-skip-'))
  try {
    const { writeFileSync } = await import('node:fs')
    writeFileSync(path.join(dir, 'CORE.cfg'), 'vlan batch 10 20\n', 'utf8')
    writeFileSync(path.join(dir, 'acc.cfg'), 'sysname ACC\n', 'utf8') // case mismatch with ACC
    writeFileSync(path.join(dir, 'GHOST.cfg'), 'sysname GHOST\n', 'utf8')

    const ceType = SAMPLE_CATALOG.find((d) => d.name === 'ENSP-CE')
    const lswType = SAMPLE_CATALOG.find((d) => d.name === 'ENSP-LSW')
    assert.equal(classifyDeviceType(ceType).syntaxFamily, 'vrp8-dc-switch')
    assert.equal(classifyDeviceType(lswType).syntaxFamily, 'yunshan-campus-switch')
    assert.match(
      diagnoseSyntaxMismatch(ceType, 'vlan batch 10 20', 'Error: Wrong parameter') || '',
      /ENSP-LSW/,
    )

    const sb = {
      id: 99,
      name: 'hw1',
      devices: [
        { id: 1, name: 'CORE', deviceType: ceType, deviceIfs: [{ id: 10, name: 'GE1/0/1' }] },
        { id: 2, name: 'ACC', deviceType: lswType, deviceIfs: [{ id: 20, name: 'GE1/0/1' }] },
      ],
      links: [],
    }

    const fakeStomp = new (class extends EventEmitter {
      connected = true
      subs = new Map()
      subscribe(dest, cb) {
        this.subs.set(dest, cb)
        return () => this.subs.delete(dest)
      }
      publish(dest, body) {
        const m = /^\/app\/console\/message\/(\d+)\/(\d+)$/.exec(dest)
        if (!m) return
        const outDest = `/user/topic/console/message/${m[1]}/${m[2]}`
        const send = (t) => setImmediate(() => this.subs.get(outDest)?.(t))
        const cmd = String(body).replace(/\r$/, '')
        if (cmd === '') send('\r\n<CORE>')
        else if (cmd === 'screen-length 0 temporary') send(`${cmd}\r\n<CORE>`)
        else if (cmd === 'system-view') send(`${cmd}\r\n[~CORE]`)
        else if (cmd.startsWith('display ')) send(`${cmd}\r\ninterface GE1/0/1\r\n<CORE>`)
        else if (cmd === 'vlan batch 10 20') send(`${cmd}\r\nError: Wrong parameter found at '^' position.\r\n[~CORE]`)
        else send(`${cmd}\r\n[~CORE]`)
      }
    })()

    const mockClient = {
      origin: 'https://mock-pro.local:8443',
      getSandbox: async () => sb,
      openConsole: async ({ sandboxId, deviceId, label, shell }) =>
        openProConsole({ stomp: fakeStomp, sandboxId, deviceId, label, shell }),
      close: () => {},
    }

    const res = await proApplyConfigs({ client: mockClient, sandboxId: 99, configDir: dir })
    assert.equal(res.ok, false)
    assert.equal(res.skipped.length, 2)
    assert.equal(res.skipped.find((s) => s.file === 'acc.cfg').suggestion, 'ACC')
    assert.deepEqual(res.unconfiguredDevices, ['ACC'])
    assert.match(res.results[0].failedAt.hint, /CloudEngine DC syntax/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1-4 & P1-5 & Proactive URL: dryRun validates without creating, in-place replace keeps sandboxId, missing URL asks user', async () => {
  // Proactive URL prompt when ENSP_PRO_URL is unset
  const prevUrl = process.env.ENSP_PRO_URL
  delete process.env.ENSP_PRO_URL
  try {
    const doc = await proDoctor({})
    assert.equal(doc.ok, false)
    assert.deepEqual(doc.needsUserInput, ['url'])
    assert.match(doc.checks[0].fix, /Ask the user/i)
  } finally {
    if (prevUrl !== undefined) process.env.ENSP_PRO_URL = prevUrl
  }

  let createdCalled = false
  const deletedLinks = []
  const deletedDevs = []
  const state = {
    sandbox: {
      id: 12,
      name: 'hw1',
      status: PRO_STATUS.TOPO.READY,
      devices: [{ id: 1, name: 'OLD', deviceType: SAMPLE_CATALOG[0], deviceIfs: [] }],
      links: [{ id: 77, leftDeviceId: 1, leftIfId: 1, rightDeviceId: 2, rightIfId: 2 }],
    },
  }
  const mockClient = {
    origin: 'https://mock-pro.local:8443',
    ensureAuth: async () => ({ userId: 1 }),
    listDeviceTypes: async () => SAMPLE_CATALOG,
    createSandbox: async () => {
      createdCalled = true
      return { id: 99 }
    },
    getSandbox: async () => state.sandbox,
    deleteLink: async (id) => deletedLinks.push(id),
    stopDevices: async () => {},
    deleteDevices: async (_sid, ids) => {
      deletedDevs.push(...ids)
      state.sandbox.devices = []
      state.sandbox.links = []
    },
    createDevices: async (_sid, specs) => {
      state.sandbox.devices = specs.map((s, i) => {
        const dt = resolveProDeviceType(s.model, SAMPLE_CATALOG)
        return {
          id: 50 + i,
          name: s.name,
          deviceType: dt,
          deviceIfs: buildDeviceInterfaces(dt).map((x, j) => ({ ...x, id: (i + 1) * 100 + j })),
        }
      })
    },
    wireLinks: async (_sid, links) => links.map((l) => ({ a: l.a, aPort: 'GE1/0/1', b: l.b, bPort: 'GE1/0/1' })),
    close: () => {},
  }

  // Dry-run must NOT call createSandbox and should warn when ENSP-CE is picked
  const dry = await proDeployTopology({
    client: mockClient,
    name: 'preview-lab',
    dryRun: true,
    devices: [
      { name: 'CORE', model: 'CE' },
      { name: 'ACC', model: 'S5700' },
      { name: 'PC1', model: 'PC', pc: { ip: '192.168.10.1', gateway: '192.168.10.254' } },
    ],
    links: [
      { a: 'CORE', aPort: 'GE1/0/1', b: 'ACC', bPort: 'GE1/0/1' },
      { a: 'ACC', aPort: 'GE1/0/2', b: 'PC1', bPort: 'GE1/0/0' },
    ],
  })
  assert.equal(dry.dryRun, true)
  assert.equal(createdCalled, false)
  assert.equal(dry.links.length, 2)
  assert.ok(dry.warnings.some((w) => w.includes('CloudEngine DC switch')))
  assert.equal(dry.addressing.length, 1)

  // In-place replace preserves sandboxId=12
  const rep = await proDeployTopology({
    client: mockClient,
    sandboxId: 12,
    replaceExisting: true,
    devices: [
      { name: 'SW1', model: 'S5700' },
      { name: 'SW2', model: 'S5700' },
    ],
    links: [{ a: 'SW1', aPort: 'GE1/0/1', b: 'SW2', bPort: 'GE1/0/1' }],
  })
  assert.equal(rep.sandboxId, 12)
  assert.deepEqual(rep.replaced, { mode: 'in-place', from: 12, to: 12 })
  assert.deepEqual(deletedLinks, [77])
  assert.deepEqual(deletedDevs, [1])
})

test('P1-7, P1-8, P1-9, P1-10: incremental start, l3-switching verify preset with PC ping, and Mermaid+addressing docx report', async () => {
  assert.ok(PRO_VERIFY_PRESETS.includes('l3-switching'))
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-pro-preset-'))
  try {
    const lswType = SAMPLE_CATALOG.find((d) => d.name === 'ENSP-LSW')
    const pcType = SAMPLE_CATALOG.find((d) => d.name === 'PC-CLIENT')
    const sb = {
      id: 77,
      name: 'hw1-l3',
      status: PRO_STATUS.TOPO.READY,
      devices: [
        { id: 1, name: 'CORE', deviceType: lswType, deviceState: PRO_STATUS.DEVICE.CONTAINER_READY, deviceIfs: [{ id: 11, name: 'GE1/0/1' }, { id: 12, name: 'GE1/0/2' }] },
        { id: 2, name: 'PC1', deviceType: pcType, deviceState: PRO_STATUS.DEVICE.CONTAINER_READY, deviceIfs: [{ id: 21, name: 'GE1/0/0' }] },
        { id: 3, name: 'PC2', deviceType: pcType, deviceState: PRO_STATUS.DEVICE.CONTAINER_READY, deviceIfs: [{ id: 31, name: 'GE1/0/0' }] },
      ],
      links: [
        { id: 1, leftDeviceId: 1, leftIfId: 11, rightDeviceId: 2, rightIfId: 21 },
        { id: 2, leftDeviceId: 1, leftIfId: 12, rightDeviceId: 3, rightIfId: 31 },
      ],
    }

    const fakeStomp = new (class extends EventEmitter {
      connected = true
      subs = new Map()
      subscribe(dest, cb) {
        this.subs.set(dest, cb)
        return () => this.subs.delete(dest)
      }
      publish(dest, body) {
        const m = /^\/app\/console\/message\/(\d+)\/(\d+)$/.exec(dest)
        if (!m) return
        const did = Number(m[2])
        const outDest = `/user/topic/console/message/${m[1]}/${did}`
        const send = (t) => setImmediate(() => this.subs.get(outDest)?.(t))
        const cmd = String(body).replace(/\r$/, '')
        if (did === 1) {
          if (cmd === '') send('\r\n<CORE>')
          else if (cmd === 'screen-length 0 temporary') send(`${cmd}\r\n<CORE>`)
          else if (cmd === 'display vlan') send(`${cmd}\r\n10 common UT:GE1/0/1(U)\r\n20 common UT:GE1/0/2(U)\r\n<CORE>`)
          else if (cmd === 'display port vlan') send(`${cmd}\r\nGE1/0/1 access 10\r\nGE1/0/2 access 20\r\n<CORE>`)
          else if (cmd === 'display ip interface brief') send(`${cmd}\r\nVlanif10 192.168.10.254/24 up up\r\nVlanif20 192.168.20.254/24 up up\r\n<CORE>`)
          else if (cmd === 'display current-configuration') send(`${cmd}\r\nsysname CORE\r\nvlan batch 10 20\r\n<CORE>`)
          else send(`${cmd}\r\n<CORE>`)
        } else {
          const ip = did === 2 ? '192.168.10.1' : '192.168.20.1'
          const gw = did === 2 ? '192.168.10.254' : '192.168.20.254'
          if (cmd === '') send(`\r\nroot@PC${did - 1}:~# `)
          else if (cmd === 'ifconfig eth0') {
            send(
              `${cmd}\r\nIPv4 address......................:  ${ip}\r\nSubnet mask.......................:  255.255.255.0\r\nGateway...........................:  ${gw}\r\nroot@PC${did - 1}:~# `,
            )
          } else if (cmd.startsWith('ping -c 4 ')) {
            send(`${cmd}\r\n64 bytes from 192.168.20.1: ttl=63\r\n4 packets transmitted, 4 packets received, 0% packet loss\r\nroot@PC${did - 1}:~# `)
          } else {
            send(`${cmd}\r\nroot@PC${did - 1}:~# `)
          }
        }
      }
    })()

    const mockClient = {
      origin: 'https://mock-pro.local:8443',
      getSandbox: async () => sb,
      startDevices: async () => {},
      waitForDevicesRunning: async () => ({ ok: true, devices: sb.devices, waitedMs: 50 }),
      waitForConsoleReady: async ({ label, shell }) => ({ ready: true, prompt: shell === 'bash' ? `root@${label}:~#` : `<${label}>`, shell, waitedMs: 20, error: null }),
      openConsole: async ({ sandboxId, deviceId, label, shell }) =>
        openProConsole({ stomp: fakeStomp, sandboxId, deviceId, label, shell }),
      close: () => {},
    }

    // Incremental device-ready events
    const readyEvents = []
    const started = await proStartDevices({
      client: mockClient,
      sandboxId: 77,
      onProgress: (ev) => {
        if (ev.phase === 'device-ready') readyEvents.push(ev.name)
      },
    })
    assert.equal(started.allReady, true)
    assert.equal(readyEvents.length, 3)

    // Preset verify including PC ifconfig + cross-PC ping
    const verified = await proVerifyLab({ client: mockClient, sandboxId: 77, preset: 'l3-switching', waitMs: 5000 })
    assert.equal(verified.ok, true, JSON.stringify(verified.results))
    assert.ok(verified.results.some((r) => r.id === 'PC1-ping-PC2' && r.pass === true))

    // Report embeds Mermaid topology and auto-inferred Vlanif + PC addressing
    const outDocx = path.join(dir, 'hw1-delivery.docx')
    const rep = await proWriteReport({ client: mockClient, sandboxId: 77, preset: 'l3-switching', out: outDocx, waitMs: 5000 })
    assert.equal(rep.verdict.ok, true)
    const txt = docxText(readFileSync(outDocx))
    assert.match(txt, /graph LR/)
    assert.match(txt, /192\.168\.10\.254\/24/)
    assert.match(txt, /192\.168\.10\.1/)
    assert.match(txt, /192\.168\.20\.1/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
