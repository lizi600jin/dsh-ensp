/**
 * Zero-dependency HTTPS/HTTP client for eNSP Pro.
 *
 * Uses `node:https` / `node:http` with a per-client `https.Agent` so
 * self-signed certificates on local eNSP Pro VMs work cleanly without setting
 * `NODE_TLS_REJECT_UNAUTHORIZED=0` globally or emitting Node TLS warnings.
 *
 * Manages an in-memory cookie jar (`Set-Cookie` -> `Cookie`) and automatically
 * forwards `X-CSRF-TOKEN` when present in cookies or set explicitly.
 *
 * @module dsh-ensp/pro/http
 */

import http from 'node:http'
import https from 'node:https'

/** Default request timeout in ms. */
const DEFAULT_TIMEOUT_MS = 30000

/**
 * Simple RFC-6265-ish in-memory cookie jar scoped to one Pro client.
 */
export class CookieJar {
  #cookies = new Map()

  /**
   * Parse `Set-Cookie` header(s) from a response and store `name=value` pairs.
   * @param {string | string[] | undefined} setCookie
   */
  ingest(setCookie) {
    if (!setCookie) return
    const list = Array.isArray(setCookie) ? setCookie : [setCookie]
    for (const raw of list) {
      const pair = String(raw).split(';')[0]?.trim()
      if (!pair) continue
      const eq = pair.indexOf('=')
      if (eq <= 0) continue
      const name = pair.slice(0, eq).trim()
      const value = pair.slice(eq + 1).trim()
      if (!value && /Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(raw)) {
        this.#cookies.delete(name)
      } else {
        this.#cookies.set(name, value)
      }
    }
  }

  /** Set a cookie directly (used in tests or token hydration). */
  set(name, value) {
    this.#cookies.set(name, String(value))
  }

  /** Read one cookie value by name. */
  get(name) {
    return this.#cookies.get(name) ?? null
  }

  /** Serialize all stored cookies for the `Cookie` request header. */
  header() {
    if (!this.#cookies.size) return ''
    return [...this.#cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  }

  /** Snapshot all cookies as a plain object. */
  toObject() {
    return Object.fromEntries(this.#cookies.entries())
  }

  /** Remove all cookies. */
  clear() {
    this.#cookies.clear()
  }
}

/**
 * Normalise a base URL string (`https://192.168.98.129:8443/` -> `https://192.168.98.129:8443`).
 * @param {string} raw
 */
export function normaliseBaseUrl(raw) {
  const trimmed = String(raw ?? '').trim().replace(/\/+$/, '')
  if (!trimmed) throw new Error('eNSP Pro URL is required (e.g. https://192.168.98.129:8443)')
  const parsed = new URL(trimmed)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`unsupported eNSP Pro URL protocol "${parsed.protocol}"; expected http: or https:`)
  }
  return parsed.origin
}

/**
 * Low-level HTTP/HTTPS transport for an eNSP Pro server.
 */
export class ProHttpClient {
  #baseUrl
  #origin
  #insecure
  #agent
  #cookies = new CookieJar()
  #csrfToken = null
  #defaultTimeoutMs

  /**
   * @param {object} options
   * @param {string} options.baseUrl - e.g. `https://192.168.98.129:8443`
   * @param {boolean} [options.insecure=true] - allow self-signed TLS certificates
   * @param {number} [options.timeoutMs=30000]
   */
  constructor({ baseUrl, insecure = true, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    this.#origin = normaliseBaseUrl(baseUrl)
    this.#baseUrl = new URL(this.#origin)
    this.#insecure = Boolean(insecure)
    this.#defaultTimeoutMs = timeoutMs
    this.#agent =
      this.#baseUrl.protocol === 'https:'
        ? new https.Agent({ keepAlive: true, rejectUnauthorized: !this.#insecure })
        : new http.Agent({ keepAlive: true })
  }

  get origin() {
    return this.#origin
  }

  get insecure() {
    return this.#insecure
  }

  get cookies() {
    return this.#cookies
  }

  get csrfToken() {
    return (
      this.#csrfToken ||
      this.#cookies.get('csrfToken') ||
      this.#cookies.get('XSRF-TOKEN') ||
      this.#cookies.get('CSRF-TOKEN') ||
      null
    )
  }

  setCsrfToken(token) {
    this.#csrfToken = token ? String(token) : null
  }

  /**
   * Perform one HTTP/HTTPS request, following optional redirects while
   * collecting cookies along every hop.
   *
   * @param {object} options
   * @param {string} options.path - absolute path or full URL
   * @param {string} [options.method='GET']
   * @param {Record<string, string>} [options.headers]
   * @param {any} [options.body] - object (JSON-encoded), string, or Buffer
   * @param {number} [options.timeoutMs]
   * @param {number} [options.maxRedirects=5]
   * @param {boolean} [options.rawResponse=false]
   * @returns {Promise<{status: number, headers: Record<string, any>, text: string, json: any, buffer: Buffer, url: string}>}
   */
  async request({
    path: reqPath,
    method = 'GET',
    headers = {},
    body,
    timeoutMs = this.#defaultTimeoutMs,
    maxRedirects = 5,
  } = {}) {
    let targetUrl = new URL(reqPath, this.#origin)
    let currentMethod = method.toUpperCase()
    let currentBody = body

    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const res = await this.#requestOnce({
        url: targetUrl,
        method: currentMethod,
        headers,
        body: currentBody,
        timeoutMs,
      })

      this.#cookies.ingest(res.headers['set-cookie'])
      const headerCsrf = res.headers['x-csrf-token'] || res.headers['csrf-token']
      if (headerCsrf) this.#csrfToken = String(headerCsrf)

      if (
        res.status >= 300 &&
        res.status < 400 &&
        res.headers.location &&
        hop < maxRedirects
      ) {
        targetUrl = new URL(res.headers.location, targetUrl)
        if (res.status === 301 || res.status === 302 || res.status === 303) {
          currentMethod = 'GET'
          currentBody = undefined
        }
        continue
      }

      const contentType = String(res.headers['content-type'] || '')
      const text = res.buffer.toString('utf8')
      let json = null
      if (contentType.includes('application/json') || (text.startsWith('{') && text.endsWith('}'))) {
        try {
          json = JSON.parse(text)
        } catch {
          json = null
        }
      }
      return {
        status: res.status,
        headers: res.headers,
        text,
        json,
        buffer: res.buffer,
        url: targetUrl.toString(),
      }
    }

    throw new Error(`too many redirects requesting ${reqPath}`)
  }

  /**
   * Perform a JSON API call and enforce eNSP Pro's `{ code: 0, data }` contract.
   *
   * @param {object} options
   * @param {string} options.path
   * @param {string} [options.method='GET']
   * @param {any} [options.body]
   * @param {Record<string, string>} [options.headers]
   * @param {number} [options.timeoutMs]
   * @returns {Promise<any>} parsed response object
   */
  async api(options) {
    const res = await this.request(options)
    if (res.status < 200 || res.status >= 300) {
      const msg = res.json?.message || res.json?.msg || res.text.slice(0, 300) || `HTTP ${res.status}`
      const err = new Error(`eNSP Pro API ${options.method || 'GET'} ${options.path} failed (HTTP ${res.status}): ${msg}`)
      err.status = res.status
      err.code = res.json?.code
      err.response = res
      throw err
    }
    if (res.json && typeof res.json === 'object' && 'code' in res.json) {
      const code = Number(res.json.code)
      if (code !== 0 && code !== 200) {
        const msg = res.json.message || res.json.msg || `API error code ${code}`
        const err = new Error(`eNSP Pro API ${options.path} returned code ${code}: ${msg}`)
        err.status = res.status
        err.code = code
        err.response = res
        throw err
      }
    }
    return res.json ?? res.text
  }

  #requestOnce({ url, method, headers, body, timeoutMs }) {
    return new Promise((resolve, reject) => {
      const isHttps = url.protocol === 'https:'
      const mod = isHttps ? https : http

      const reqHeaders = {
        Accept: 'application/json, text/plain, */*',
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
        ...headers,
      }

      const cookieHeader = this.#cookies.header()
      if (cookieHeader && !reqHeaders.Cookie && !reqHeaders.cookie) {
        reqHeaders.Cookie = cookieHeader
      }

      const csrf = this.csrfToken
      if (csrf && !reqHeaders['X-CSRF-TOKEN'] && !reqHeaders['x-csrf-token']) {
        reqHeaders['X-CSRF-TOKEN'] = csrf
      }

      let payload = null
      if (body !== undefined && body !== null) {
        if (Buffer.isBuffer(body)) {
          payload = body
        } else if (typeof body === 'string') {
          payload = Buffer.from(body, 'utf8')
        } else {
          payload = Buffer.from(JSON.stringify(body), 'utf8')
          if (!reqHeaders['Content-Type'] && !reqHeaders['content-type']) {
            reqHeaders['Content-Type'] = 'application/json; charset=UTF-8'
          }
        }
        reqHeaders['Content-Length'] = String(payload.length)
      }

      const sameOrigin = url.origin === this.#origin
      const agent = sameOrigin
        ? this.#agent
        : isHttps
          ? new https.Agent({ rejectUnauthorized: !this.#insecure })
          : undefined

      const req = mod.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || (isHttps ? 443 : 80),
          path: `${url.pathname}${url.search}`,
          method,
          headers: reqHeaders,
          agent,
        },
        (res) => {
          const chunks = []
          res.on('data', (chunk) => chunks.push(chunk))
          res.on('end', () => {
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              buffer: Buffer.concat(chunks),
            })
          })
          res.on('error', reject)
        },
      )

      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`request timeout after ${timeoutMs}ms: ${method} ${url.pathname}`))
      })
      req.on('error', reject)

      if (payload) req.write(payload)
      req.end()
    })
  }

  /** Destroy pooled keep-alive sockets. */
  close() {
    this.#agent?.destroy?.()
  }
}
