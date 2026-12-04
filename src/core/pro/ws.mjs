/**
 * Minimal zero-dependency RFC 6455 WebSocket client over `node:tls` / `node:net`.
 *
 * Built specifically so `dsh-ensp` works on Node 18+ against self-signed HTTPS
 * eNSP Pro VMs with session `Cookie` forwarding and zero external packages.
 *
 * @module dsh-ensp/pro/ws
 */

import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import tls from 'node:tls'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

const OPCODE = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
}

/**
 * Encode one client-to-server WebSocket frame (RFC 6455 requires client masking).
 * @param {number} opcode
 * @param {Buffer} payload
 * @returns {Buffer}
 */
export function encodeFrame(opcode, payload = Buffer.alloc(0)) {
  const len = payload.length
  let headerLen = 2
  if (len >= 126 && len < 65536) headerLen += 2
  else if (len >= 65536) headerLen += 8

  const mask = crypto.randomBytes(4)
  const frame = Buffer.allocUnsafe(headerLen + 4 + len)
  frame[0] = 0x80 | (opcode & 0x0f) // FIN = 1

  let offset = 2
  if (len < 126) {
    frame[1] = 0x80 | len
  } else if (len < 65536) {
    frame[1] = 0x80 | 126
    frame.writeUInt16BE(len, 2)
    offset = 4
  } else {
    frame[1] = 0x80 | 127
    frame.writeBigUInt64BE(BigInt(len), 2)
    offset = 10
  }

  mask.copy(frame, offset)
  offset += 4
  for (let i = 0; i < len; i += 1) {
    frame[offset + i] = payload[i] ^ mask[i & 3]
  }
  return frame
}

/**
 * Try to parse one WebSocket frame from the head of `buf`.
 * @param {Buffer} buf
 * @returns {{fin: boolean, opcode: number, payload: Buffer, bytesConsumed: number} | null}
 */
export function decodeFrame(buf) {
  if (buf.length < 2) return null
  const b0 = buf[0]
  const b1 = buf[1]
  const fin = (b0 & 0x80) !== 0
  const opcode = b0 & 0x0f
  const masked = (b1 & 0x80) !== 0
  let len = b1 & 0x7f
  let offset = 2

  if (len === 126) {
    if (buf.length < 4) return null
    len = buf.readUInt16BE(2)
    offset = 4
  } else if (len === 127) {
    if (buf.length < 10) return null
    len = Number(buf.readBigUInt64BE(2))
    offset = 10
  }

  const maskLen = masked ? 4 : 0
  const total = offset + maskLen + len
  if (buf.length < total) return null

  let payload
  if (masked) {
    const mask = buf.subarray(offset, offset + 4)
    const raw = buf.subarray(offset + 4, total)
    payload = Buffer.allocUnsafe(len)
    for (let i = 0; i < len; i += 1) payload[i] = raw[i] ^ mask[i & 3]
  } else {
    payload = Buffer.from(buf.subarray(offset, total))
  }

  return { fin, opcode, payload, bytesConsumed: total }
}

/**
 * RFC 6455 WebSocket client.
 *
 * Emits:
 * - `'open'`
 * - `'message'` `(textOrBuffer: string | Buffer, isBinary: boolean)`
 * - `'close'` `(code: number, reason: string)`
 * - `'error'` `(error: Error)`
 */
export class ProWebSocket extends EventEmitter {
  #socket = null
  #buf = Buffer.alloc(0)
  #fragOpcode = null
  #fragChunks = []
  #opened = false
  #closed = false

  constructor() {
    super()
  }

  get open() {
    return this.#opened && !this.#closed
  }

  /**
   * Connect to a `ws://` or `wss://` endpoint.
   *
   * @param {object} options
   * @param {string} options.url
   * @param {Record<string, string>} [options.headers]
   * @param {string[]} [options.protocols]
   * @param {boolean} [options.insecure=true]
   * @param {number} [options.timeoutMs=15000]
   * @returns {Promise<ProWebSocket>}
   */
  connect({ url, headers = {}, protocols = [], insecure = true, timeoutMs = 15000 }) {
    return new Promise((resolve, reject) => {
      const parsed = new URL(url)
      const isTls = parsed.protocol === 'wss:' || parsed.protocol === 'https:'
      const port = Number(parsed.port || (isTls ? 443 : 80))
      const key = crypto.randomBytes(16).toString('base64')
      const expectedAccept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64')

      let settled = false
      const fail = (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.#socket?.destroy()
        reject(err)
      }

      const timer = setTimeout(() => fail(new Error(`WebSocket handshake timeout (${timeoutMs}ms): ${url}`)), timeoutMs)

      const socket = isTls
        ? tls.connect({
            host: parsed.hostname,
            port,
            servername: net.isIP(parsed.hostname) ? undefined : parsed.hostname,
            rejectUnauthorized: !insecure,
          })
        : net.connect({ host: parsed.hostname, port })

      this.#socket = socket

      const hostHeader = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname
      const reqLines = [
        `GET ${parsed.pathname}${parsed.search} HTTP/1.1`,
        `Host: ${hostHeader}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
      ]
      if (protocols.length) {
        reqLines.push(`Sec-WebSocket-Protocol: ${protocols.join(', ')}`)
      }
      for (const [k, v] of Object.entries(headers)) {
        if (v !== undefined && v !== null && v !== '') reqLines.push(`${k}: ${v}`)
      }
      reqLines.push('', '')

      let handshakeDone = false
      let handshakeBuf = Buffer.alloc(0)

      socket.once(isTls ? 'secureConnect' : 'connect', () => {
        socket.setNoDelay(true)
        socket.write(reqLines.join('\r\n'))
      })

      socket.on('data', (chunk) => {
        if (!handshakeDone) {
          handshakeBuf = Buffer.concat([handshakeBuf, chunk])
          const sep = handshakeBuf.indexOf('\r\n\r\n')
          if (sep === -1) return
          const headerText = handshakeBuf.subarray(0, sep).toString('latin1')
          const remainder = handshakeBuf.subarray(sep + 4)
          const lines = headerText.split('\r\n')
          const statusLine = lines[0] || ''
          if (!/^HTTP\/1\.[01]\s+101\b/i.test(statusLine)) {
            return fail(new Error(`WebSocket upgrade failed: ${statusLine}`))
          }
          const respHeaders = {}
          for (const line of lines.slice(1)) {
            const idx = line.indexOf(':')
            if (idx > 0) {
              respHeaders[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim()
            }
          }
          if (respHeaders['sec-websocket-accept'] !== expectedAccept) {
            return fail(new Error('WebSocket handshake failed: invalid Sec-WebSocket-Accept'))
          }

          handshakeDone = true
          this.#opened = true
          settled = true
          clearTimeout(timer)
          this.emit('open')
          resolve(this)
          if (remainder.length) this.#onBytes(remainder)
          return
        }
        this.#onBytes(chunk)
      })

      socket.on('error', (err) => {
        if (!settled) return fail(err)
        this.#closed = true
        this.emit('error', err)
      })

      socket.on('close', () => {
        if (!settled) return fail(new Error('WebSocket closed during handshake'))
        if (!this.#closed) {
          this.#closed = true
          this.emit('close', 1006, '')
        }
      })
    })
  }

  #onBytes(chunk) {
    this.#buf = Buffer.concat([this.#buf, chunk])
    for (;;) {
      const frame = decodeFrame(this.#buf)
      if (!frame) break
      this.#buf = this.#buf.subarray(frame.bytesConsumed)

      if (frame.opcode === OPCODE.PING) {
        if (this.open) this.#socket.write(encodeFrame(OPCODE.PONG, frame.payload))
        continue
      }
      if (frame.opcode === OPCODE.PONG) continue
      if (frame.opcode === OPCODE.CLOSE) {
        const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1000
        const reason = frame.payload.length > 2 ? frame.payload.subarray(2).toString('utf8') : ''
        if (!this.#closed) {
          this.#closed = true
          try {
            this.#socket.write(encodeFrame(OPCODE.CLOSE, frame.payload.subarray(0, 2)))
          } catch {
            /* ignore */
          }
          this.#socket.end()
          this.emit('close', code, reason)
        }
        return
      }

      if (frame.opcode === OPCODE.TEXT || frame.opcode === OPCODE.BINARY) {
        if (frame.fin) {
          const isBin = frame.opcode === OPCODE.BINARY
          this.emit('message', isBin ? frame.payload : frame.payload.toString('utf8'), isBin)
        } else {
          this.#fragOpcode = frame.opcode
          this.#fragChunks = [frame.payload]
        }
      } else if (frame.opcode === OPCODE.CONTINUATION && this.#fragOpcode !== null) {
        this.#fragChunks.push(frame.payload)
        if (frame.fin) {
          const full = Buffer.concat(this.#fragChunks)
          const isBin = this.#fragOpcode === OPCODE.BINARY
          this.#fragOpcode = null
          this.#fragChunks = []
          this.emit('message', isBin ? full : full.toString('utf8'), isBin)
        }
      }
    }
  }

  /** Send a UTF-8 text frame. */
  send(text) {
    if (!this.open) throw new Error('WebSocket is not open')
    this.#socket.write(encodeFrame(OPCODE.TEXT, Buffer.from(String(text), 'utf8')))
  }

  /** Close the WebSocket gracefully. */
  close(code = 1000, reason = '') {
    if (this.#closed) return
    this.#closed = true
    try {
      const reasonBuf = Buffer.from(reason, 'utf8')
      const payload = Buffer.allocUnsafe(2 + reasonBuf.length)
      payload.writeUInt16BE(code, 0)
      reasonBuf.copy(payload, 2)
      this.#socket?.write(encodeFrame(OPCODE.CLOSE, payload))
      this.#socket?.end()
    } catch {
      /* ignore */
    }
    this.emit('close', code, reason)
  }
}
