/**
 * Zero-dependency STOMP 1.2 client over WebSocket / SockJS for eNSP Pro.
 *
 * eNSP Pro's frontend opens a STOMP connection over `/web.socket` (Spring
 * WebSocket + SockJS), subscribing under `/user/topic/*` and publishing under
 * `/app/*`. Spring's SockJS endpoint also accepts direct WebSocket connections
 * on `/web.socket/websocket` (raw STOMP frames) as well as SockJS session paths
 * `/web.socket/<server>/<session>/websocket` (`o`, `h`, `a["..."]`, `c[...]`).
 *
 * This client supports both transparently and multiplexes multiple console and
 * sandbox event subscriptions over a single socket.
 *
 * @module dsh-ensp/pro/stomp
 */

import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'

import { ProWebSocket } from './ws.mjs'

/**
 * Serialize a STOMP 1.2 frame.
 * @param {string} command
 * @param {Record<string, string|number>} [headers]
 * @param {string|null} [body]
 * @returns {string}
 */
export function buildStompFrame(command, headers = {}, body = '') {
  const lines = [command]
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined && v !== null) lines.push(`${k}:${v}`)
  }
  const textBody = body === null || body === undefined ? '' : String(body)
  return `${lines.join('\n')}\n\n${textBody}\0`
}

/**
 * Parse one STOMP 1.2 frame. Returns null for heartbeat-only chunks.
 * @param {string} raw
 * @returns {{command: string, headers: Record<string, string>, body: string} | null}
 */
export function parseStompFrame(raw) {
  const cleaned = String(raw ?? '').replace(/^\r?\n+/, '')
  if (!cleaned) return null
  const nul = cleaned.indexOf('\0')
  const frameText = nul >= 0 ? cleaned.slice(0, nul) : cleaned
  if (!frameText.trim()) return null

  const splitIdx = frameText.indexOf('\n\n')
  const crlfSplit = frameText.indexOf('\r\n\r\n')
  let headPart
  let body
  if (crlfSplit >= 0 && (splitIdx < 0 || crlfSplit < splitIdx)) {
    headPart = frameText.slice(0, crlfSplit)
    body = frameText.slice(crlfSplit + 4)
  } else if (splitIdx >= 0) {
    headPart = frameText.slice(0, splitIdx)
    body = frameText.slice(splitIdx + 2)
  } else {
    headPart = frameText
    body = ''
  }

  const lines = headPart.split(/\r?\n/)
  const command = lines[0]?.trim()
  if (!command) return null
  const headers = {}
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':')
    if (colon > 0) {
      headers[line.slice(0, colon)] = line.slice(colon + 1)
    }
  }
  return { command, headers, body }
}

/**
 * STOMP 1.2 client tailored to eNSP Pro's `/web.socket` broker.
 */
export class ProStompClient extends EventEmitter {
  #ws = null
  #sockJsMode = false
  #connected = false
  #subSeq = 0
  #subs = new Map() // subId -> { destination, callback }
  #destToIds = new Map() // destination -> Set<subId>
  #pingTimer = null
  #heartbeatTimer = null
  #stompBuf = ''

  get connected() {
    return this.#connected
  }

  /**
   * Connect to the eNSP Pro STOMP broker.
   *
   * Tries raw WebSocket `/web.socket/websocket` first (fastest, no SockJS JSON
   * overhead) and falls back to SockJS `/web.socket/<server>/<session>/websocket`
   * if the server requires SockJS framing.
   *
   * @param {object} options
   * @param {string} options.origin - e.g. `https://192.168.98.129:8443`
   * @param {string} [options.endpoint='/web.socket']
   * @param {Record<string, string>} [options.headers] - e.g. `{ Cookie, 'X-CSRF-TOKEN' }`
   * @param {boolean} [options.insecure=true]
   * @param {number} [options.timeoutMs=15000]
   * @param {boolean} [options.useSockJs=false]
   * @param {ProWebSocket} [options.ws] - injectable socket for tests
   */
  async connect({
    origin,
    endpoint = '/web.socket',
    headers = {},
    insecure = true,
    timeoutMs = 15000,
    useSockJs = false,
    ws: injectedWs,
  }) {
    if (injectedWs) {
      this.#ws = injectedWs
      this.#sockJsMode = Boolean(useSockJs)
      return this.#stompHandshake(timeoutMs)
    }

    const wsOrigin = origin.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:')
    const cleanEndpoint = endpoint.replace(/\/+$/, '')

    const candidates = useSockJs
      ? [
          {
            sockJs: true,
            url: `${wsOrigin}${cleanEndpoint}/${String(Math.floor(Math.random() * 900) + 100)}/${crypto.randomBytes(6).toString('hex')}/websocket`,
          },
          { sockJs: false, url: `${wsOrigin}${cleanEndpoint}/websocket` },
        ]
      : [
          { sockJs: false, url: `${wsOrigin}${cleanEndpoint}/websocket` },
          {
            sockJs: true,
            url: `${wsOrigin}${cleanEndpoint}/${String(Math.floor(Math.random() * 900) + 100)}/${crypto.randomBytes(6).toString('hex')}/websocket`,
          },
        ]

    let lastErr
    for (const candidate of candidates) {
      const socket = new ProWebSocket()
      try {
        await socket.connect({
          url: candidate.url,
          headers: { Origin: origin, ...headers },
          protocols: candidate.sockJs ? [] : ['v12.stomp', 'v11.stomp', 'v10.stomp'],
          insecure,
          timeoutMs,
        })
        this.#ws = socket
        this.#sockJsMode = candidate.sockJs
        await this.#stompHandshake(timeoutMs)
        return this
      } catch (err) {
        lastErr = err
        try {
          socket.close()
        } catch {
          /* ignore */
        }
      }
    }
    throw lastErr || new Error('failed to connect to eNSP Pro STOMP broker')
  }

  #sendWire(stompFrame) {
    if (!this.#ws) throw new Error('STOMP transport is not connected')
    if (this.#sockJsMode) {
      this.#ws.send(JSON.stringify([stompFrame]))
    } else {
      this.#ws.send(stompFrame)
    }
  }

  #stompHandshake(timeoutMs) {
    return new Promise((resolve, reject) => {
      let settled = false
      let connectSent = false

      const sendConnect = () => {
        if (connectSent) return
        connectSent = true
        this.#sendWire(
          buildStompFrame('CONNECT', {
            'accept-version': '1.2,1.1,1.0',
            'heart-beat': '30000,30000',
          }),
        )
      }

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        reject(new Error(`STOMP CONNECT timeout after ${timeoutMs}ms`))
      }, timeoutMs)

      const finish = (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) reject(err)
        else resolve(this)
      }

      const handleStompText = (text) => {
        if (text === '\n' || text === '\r\n') return
        this.#stompBuf += text
        let nulIdx
        while ((nulIdx = this.#stompBuf.indexOf('\0')) !== -1) {
          const rawFrame = this.#stompBuf.slice(0, nulIdx + 1)
          this.#stompBuf = this.#stompBuf.slice(nulIdx + 1)
          const frame = parseStompFrame(rawFrame)
          if (!frame) continue

          if (frame.command === 'CONNECTED') {
            this.#connected = true
            this.#startKeepalives()
            this.emit('connected', frame)
            finish(null)
          } else if (frame.command === 'MESSAGE') {
            const subId = frame.headers.subscription
            const dest = frame.headers.destination
            const entry = subId ? this.#subs.get(subId) : null
            if (entry) {
              entry.callback(frame.body, frame)
            } else if (dest && this.#destToIds.has(dest)) {
              for (const id of this.#destToIds.get(dest)) {
                this.#subs.get(id)?.callback(frame.body, frame)
              }
            }
            this.emit('message', frame)
          } else if (frame.command === 'ERROR') {
            const msg = frame.headers.message || frame.body || 'STOMP broker error'
            const err = new Error(`STOMP error: ${msg}`)
            if (!settled) finish(err)
            else this.emit('error', err)
          }
        }
      }

      this.#ws.on('message', (data) => {
        const str = Buffer.isBuffer(data) ? data.toString('utf8') : String(data)
        if (this.#sockJsMode) {
          if (str === 'o') {
            sendConnect()
            return
          }
          if (str === 'h') return
          if (str.startsWith('a')) {
            try {
              const items = JSON.parse(str.slice(1))
              for (const item of items) handleStompText(String(item))
            } catch {
              /* ignore malformed SockJS frame */
            }
            return
          }
          if (str.startsWith('c')) {
            if (!settled) finish(new Error(`SockJS closed during handshake: ${str}`))
            return
          }
        }
        handleStompText(str)
      })

      this.#ws.on('error', (err) => {
        this.#connected = false
        this.#stopKeepalives()
        if (!settled) finish(err)
        else this.emit('error', err)
      })

      this.#ws.on('close', (code, reason) => {
        this.#connected = false
        this.#stopKeepalives()
        if (!settled) finish(new Error(`WebSocket closed before STOMP CONNECTED (${code} ${reason})`))
        this.emit('close', code, reason)
      })

      if (!this.#sockJsMode) sendConnect()
    })
  }

  #startKeepalives() {
    this.#stopKeepalives()
    // Standard STOMP 1.2 heartbeat (`\n`). Avoid publishing to `/user/topic/ping`
    // because Spring's broker rejects SENDs on user-topic destinations over raw
    // WebSocket with `Failed to send message to ExecutorSubscribableChannel`.
    this.#heartbeatTimer = setInterval(() => {
      if (!this.#connected) return
      try {
        this.#sendWire('\n')
      } catch {
        /* ignore */
      }
    }, 25000)
    this.#heartbeatTimer.unref?.()
  }

  #stopKeepalives() {
    if (this.#pingTimer) clearInterval(this.#pingTimer)
    if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer)
    this.#pingTimer = null
    this.#heartbeatTimer = null
  }

  /**
   * Subscribe to a STOMP destination.
   * @param {string} destination - full STOMP destination, e.g. `/user/topic/console/message/1/2`
   * @param {(body: string, frame: object) => void} callback
   * @returns {() => void} unsubscribe function
   */
  subscribe(destination, callback) {
    if (!this.#connected) throw new Error('STOMP client is not connected')
    const id = `sub-${++this.#subSeq}`
    this.#subs.set(id, { destination, callback })
    if (!this.#destToIds.has(destination)) this.#destToIds.set(destination, new Set())
    this.#destToIds.get(destination).add(id)
    this.#sendWire(buildStompFrame('SUBSCRIBE', { id, destination }))
    return () => this.unsubscribe(id)
  }

  /** Unsubscribe by subscription id. */
  unsubscribe(id) {
    const entry = this.#subs.get(id)
    if (!entry) return
    this.#subs.delete(id)
    this.#destToIds.get(entry.destination)?.delete(id)
    if (this.#connected) {
      try {
        this.#sendWire(buildStompFrame('UNSUBSCRIBE', { id }))
      } catch {
        /* ignore */
      }
    }
  }

  /** Publish a STOMP SEND frame. */
  publish(destination, body = '') {
    if (!this.#connected) throw new Error('STOMP client is not connected')
    const headers = { destination }
    if (body !== null && body !== undefined && body !== '') {
      headers['content-length'] = Buffer.byteLength(String(body), 'utf8')
    }
    this.#sendWire(buildStompFrame('SEND', headers, body ?? ''))
  }

  /** Gracefully disconnect STOMP and close the underlying WebSocket. */
  close() {
    this.#stopKeepalives()
    if (this.#connected) {
      try {
        this.#sendWire(buildStompFrame('DISCONNECT'))
      } catch {
        /* ignore */
      }
    }
    this.#connected = false
    this.#subs.clear()
    this.#destToIds.clear()
    this.#ws?.close()
    this.#ws = null
  }
}
