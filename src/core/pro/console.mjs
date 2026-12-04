/**
 * eNSP Pro device console transport over STOMP/WebSocket.
 *
 * Adapts eNSP Pro's STOMP console topics:
 *   subscribe: /user/topic/console/message/{sandboxId}/{deviceId}
 *              /user/topic/console/heartbeat/{sandboxId}/{deviceId}
 *   publish:   /app/console/connect/{sandboxId}/{deviceId}
 *              /app/console/message/{sandboxId}/{deviceId}
 *              /app/console/heartbeat/{sandboxId}/{deviceId}
 *              /app/console/close/{sandboxId}/{deviceId}
 *
 * into the socket-like EventEmitter interface expected by {@link ConsoleSession},
 * so every VRP primitive (`prime`, `exec`, `pushConfig`, `queryDevice`,
 * `runAcceptance`, `waitForCondition`, `backupConfigs`, `writeReport`) works
 * identically against eNSP Pro devices (including third-party IPS & AntiDDoS).
 *
 * @module dsh-ensp/pro/console
 */

import { EventEmitter } from 'node:events'

import { ConsoleSession } from '../console.mjs'

/**
 * Socket-like adapter wrapping one eNSP Pro device console on a shared STOMP client.
 */
export class ProConsoleStream extends EventEmitter {
  #stomp
  #sandboxId
  #deviceId
  #closed = false
  #unsubMsg = null
  #unsubHb = null
  #hbTimer = null
  #onActivity = null
  #onStompClose
  #onStompError

  /**
   * @param {object} options
   * @param {import('./stomp.mjs').ProStompClient} options.stomp
   * @param {number|string} options.sandboxId
   * @param {number|string} options.deviceId
   * @param {() => void} [options.onActivity]
   * @param {number} [options.heartbeatMs=30000]
   */
  constructor({ stomp, sandboxId, deviceId, onActivity = null, heartbeatMs = 30000 }) {
    super()
    this.#stomp = stomp
    this.#sandboxId = sandboxId
    this.#deviceId = deviceId
    this.#onActivity = onActivity

    const key = `${sandboxId}/${deviceId}`
    this.#unsubMsg = stomp.subscribe(`/user/topic/console/message/${key}`, (body) => {
      if (this.#closed) return
      if (body !== undefined && body !== null && body !== '') {
        this.emit('data', String(body))
      }
    })
    this.#unsubHb = stomp.subscribe(`/user/topic/console/heartbeat/${key}`, () => {})

    stomp.publish(`/app/console/connect/${key}`, '')

    this.#hbTimer = setInterval(() => {
      if (this.#closed || !this.#stomp.connected) return
      try {
        this.#stomp.publish(`/app/console/heartbeat/${key}`, '')
      } catch {
        /* ignore */
      }
    }, heartbeatMs)
    this.#hbTimer.unref?.()

    this.#onStompClose = () => {
      if (!this.#closed) {
        this.#closed = true
        this.#cleanupTimers()
        this.emit('close')
      }
    }
    this.#onStompError = (err) => {
      if (!this.#closed) {
        this.#closed = true
        this.#cleanupTimers()
        this.emit('error', err)
      }
    }
    stomp.on('close', this.#onStompClose)
    stomp.on('error', this.#onStompError)
  }

  /** Compatibility stub for `ConsoleSession`. */
  setEncoding() {}

  /** Send raw keystrokes / commands into the device console. */
  write(chunk) {
    if (this.#closed) return false
    const key = `${this.#sandboxId}/${this.#deviceId}`
    this.#stomp.publish(`/app/console/message/${key}`, String(chunk))
    this.#onActivity?.()
    return true
  }

  #cleanupTimers() {
    if (this.#hbTimer) clearInterval(this.#hbTimer)
    this.#hbTimer = null
    this.#stomp.off('close', this.#onStompClose)
    this.#stomp.off('error', this.#onStompError)
  }

  /** Disconnect this device console without tearing down the shared STOMP socket. */
  destroy() {
    if (this.#closed) return
    this.#closed = true
    this.#cleanupTimers()
    const key = `${this.#sandboxId}/${this.#deviceId}`
    try {
      if (this.#stomp.connected) {
        this.#stomp.publish(`/app/console/close/${key}`, '')
      }
    } catch {
      /* ignore */
    }
    try {
      this.#unsubMsg?.()
    } catch {
      /* ignore */
    }
    try {
      this.#unsubHb?.()
    } catch {
      /* ignore */
    }
    this.emit('close')
  }
}

/**
 * Open a {@link ConsoleSession} against an eNSP Pro device over STOMP/WebSocket.
 *
 * @param {object} options
 * @param {import('./stomp.mjs').ProStompClient} options.stomp
 * @param {number|string} options.sandboxId
 * @param {number|string} options.deviceId
 * @param {string} [options.label]
 * @param {{username?: string, password?: string, newPassword?: string, changePassword?: boolean}} [options.auth]
 * @param {() => void} [options.onActivity]
 * @returns {ConsoleSession}
 */
export function openProConsole({ stomp, sandboxId, deviceId, label, auth, shell = 'vrp', onActivity }) {
  const stream = new ProConsoleStream({ stomp, sandboxId, deviceId, onActivity })
  return new ConsoleSession(stream, label ?? `pro:${sandboxId}/${deviceId}`, { auth, shell })
}
