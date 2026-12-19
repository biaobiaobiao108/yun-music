import { getConfig } from '@/runtime/appContext'
import path from 'node:path'
import { isIP } from 'node:net'

export interface ContextOptions {
  remoteAddress?: string
}

export const NO_STORE_HEADERS = {
  'Cache-Control': 'no-cache, no-store, must-revalidate',
} as const

const firstHeaderValue = (value: string | null): string | null => {
  const first = value?.split(',')[0]?.trim()
  return first || null
}

const lastHeaderValue = (value: string | null): string | null => {
  const parts = value?.split(',')
  const last = parts?.[parts.length - 1]?.trim()
  return last || null
}

const forwardedParameter = (header: string | null, name: string): string | null => {
  const lastEntry = lastHeaderValue(header)
  if (!lastEntry) return null
  const match = lastEntry.match(new RegExp(`(?:^|;)\\s*${name}=\\s*(?:"([^"]+)"|([^;\\s]+))`, 'i'))
  return (match?.[1] || match?.[2] || '').trim() || null
}

const normalizeAddress = (value: string): string => value.replace(/^\[|\]$/g, '').toLowerCase()

const normalizeForwardedAddress = (value: string | undefined): string | null => {
  if (!value) return null
  let candidate = value.trim()
  if (candidate.startsWith('"') && candidate.endsWith('"')) {
    candidate = candidate.slice(1, -1).trim()
  }
  const bracketed = candidate.match(/^\[([^\]]+)\](?::\d+)?$/)
  if (bracketed) candidate = bracketed[1]
  else {
    const ipv4WithPort = candidate.match(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/)
    if (ipv4WithPort) candidate = ipv4WithPort[1]
  }
  const normalized = normalizeAddress(candidate)
  return isIP(normalized) > 0 ? normalized : null
}

const HTTP_TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

// Request bodies are buffered before JSON/FormData parsing. Track their
// declared size when available, then grow the reservation as chunked bodies
// arrive. This bounds aggregate buffered input without charging every small
// request for its route's full maximum body size.
const MAX_BUFFERED_REQUEST_BODY_BYTES = 128 * 1024 * 1024
// The buffered bytes are not the peak: joining the chunks, decoding UTF-8 and
// parsing JSON retain roughly twice the wire size. Reserve that overhead so a
// 256 MiB container cannot be OOMed by concurrent maximum-size JSON bodies.
const BUFFERED_BODY_OVERHEAD_FACTOR = 2
let bufferedRequestBodyBudgetBytes = 0

export const isValidHttpHeaderName = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && HTTP_TOKEN_PATTERN.test(value)

export const normalizeTrustedProxyAddresses = (value: unknown): string[] => {
  const values = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(',')
      : value == null
        ? ['127.0.0.1', '::1']
        : null
  if (!values) throw new Error('可信代理地址格式无效')

  const normalized = [
    ...new Set(
      values
        .map(item => String(item).trim())
        .filter(Boolean)
        .map(normalizeAddress),
    ),
  ]
  if (normalized.some(address => isIP(address) === 0)) throw new Error('可信代理地址必须是 IP 地址')
  return normalized
}

const isTrustedProxyAddress = (socketAddress: string): boolean => {
  if (!getConfig()['proxy.enabled']) return false
  const configured = getConfig()['proxy.trustedAddresses']
  if (!Array.isArray(configured) || configured.length === 0) return false
  const normalizedSocket = normalizeAddress(socketAddress)
  return configured.some(address => normalizeAddress(String(address)) === normalizedSocket)
}

/**
 * TLS usually terminates at the reverse proxy, so restore the public protocol
 * and host from standard forwarding headers before checking same-origin CORS.
 */
export const resolveRequestOrigin = (
  request: Request,
  internalUrl: URL,
  trustForwardedHeaders = false,
  trustForwardedHost = true,
): string => {
  if (!trustForwardedHeaders) return internalUrl.origin

  const forwardedProtocol =
    lastHeaderValue(request.headers.get('x-forwarded-proto')) ||
    (trustForwardedHost ? forwardedParameter(request.headers.get('forwarded'), 'proto') : null)
  const forwardedHost =
    (trustForwardedHost ? lastHeaderValue(request.headers.get('x-forwarded-host')) : null) ||
    (trustForwardedHost ? forwardedParameter(request.headers.get('forwarded'), 'host') : null) ||
    firstHeaderValue(request.headers.get('host'))

  const externalUrl = new URL(internalUrl.href)
  if (forwardedProtocol === 'http' || forwardedProtocol === 'https') {
    externalUrl.protocol = `${forwardedProtocol}:`
  }

  if (forwardedHost) {
    try {
      const hostUrl = new URL(`${externalUrl.protocol}//${forwardedHost}`)
      if (!hostUrl.username && !hostUrl.password && hostUrl.pathname === '/') {
        externalUrl.hostname = hostUrl.hostname
        externalUrl.port = hostUrl.port
      }
    } catch {
      // Ignore malformed forwarding headers and keep Bun's internal origin.
    }
  }

  return externalUrl.origin
}

/**
 * Without a trusted proxy, accept forwarded origin only when it exactly matches
 * the browser Origin. Cross-site origins still receive the internal origin and
 * are rejected by CORS, so a spoofed X-Forwarded-Host has no effect.
 */
const resolveContextRequestOrigin = (request: Request, internalUrl: URL, trustedProxy: boolean): string => {
  if (trustedProxy) return resolveRequestOrigin(request, internalUrl, true, true)

  const browserOrigin = request.headers.get('origin')
  if (!browserOrigin) return internalUrl.origin

  const forwardedOrigin = resolveRequestOrigin(request, internalUrl, true, false)
  return browserOrigin === forwardedOrigin ? forwardedOrigin : internalUrl.origin
}

/** Preserve Chinese server messages; replace technical/source errors with fallback. */
export const toUserMessage = (err: unknown, fallback: string): string => {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  return /[\u4e00-\u9fa5]/.test(raw) ? raw : fallback
}

export class HttpContext {
  readonly request: Request
  readonly url: URL
  readonly requestOrigin: string
  readonly isSecure: boolean
  readonly pathname: string
  readonly method: string
  readonly query: URLSearchParams
  readonly headers: Headers
  readonly state = new Map<string, unknown>()
  readonly params: Record<string, string> = {}
  readonly remoteAddress: string
  readonly requestId: string
  /** True when the socket peer is the configured trusted proxy. */
  readonly trustedProxy: boolean

  private _cookies: Record<string, string> | null = null
  private _reservedBodyBudgetBytes = 0

  constructor(request: Request, options?: ContextOptions) {
    this.request = request
    this.url = new URL(request.url)
    this.pathname = this.url.pathname
    this.method = request.method.toUpperCase()
    this.query = this.url.searchParams
    this.headers = request.headers
    const socketAddress = options?.remoteAddress || ''
    const trustedProxy = isTrustedProxyAddress(socketAddress)
    this.trustedProxy = trustedProxy
    this.remoteAddress = this.resolveRemoteAddress(options?.remoteAddress)
    // Client IP forwarding requires a trusted proxy socket. Origin forwarding
    // may also match the browser Origin, so Docker proxies need no fixed IPs.
    this.requestOrigin = resolveContextRequestOrigin(request, this.url, trustedProxy)
    this.isSecure = this.requestOrigin.startsWith('https://')
    const incomingRequestId = request.headers.get('x-request-id')?.trim() || ''
    this.requestId = /^[A-Za-z0-9._-]{1,64}$/.test(incomingRequestId) ? incomingRequestId : crypto.randomUUID()
  }

  /** Trust forwarding headers only from a configured proxy; otherwise all visitors share one rate-limit bucket. */
  private resolveRemoteAddress(socketAddress?: string): string {
    if (getConfig()['proxy.enabled'] && isTrustedProxyAddress(socketAddress || '')) {
      const headerName = (getConfig()['proxy.header'] || 'x-forwarded-for').toLowerCase()
      const forwarded = this.headers.get(headerName)
      if (forwarded) {
        const forwardedValues = forwarded.split(',')
        // A trusted proxy appends the peer address, so the rightmost value is
        // authoritative; the leftmost may be client-controlled.
        const value = forwardedValues[forwardedValues.length - 1]
        const normalized = normalizeForwardedAddress(value?.trim())
        if (normalized) return normalized
      }
    }
    return socketAddress || '127.0.0.1'
  }

  get cookies(): Record<string, string> {
    if (this._cookies) return this._cookies
    const cookieHeader = this.headers.get('cookie')
    if (!cookieHeader) {
      this._cookies = Object.create(null) as Record<string, string>
      return this._cookies
    }
    const parsed = Object.create(null) as Record<string, string>
    for (const item of cookieHeader.split(';')) {
      const [key, ...rest] = item.trim().split('=')
      if (key) {
        try {
          parsed[key.trim()] = decodeURIComponent(rest.join('='))
        } catch {
          parsed[key.trim()] = rest.join('=')
        }
      }
    }
    this._cookies = parsed
    return this._cookies
  }

  async bodyJson<T = unknown>(maxBytes = 20 * 1024 * 1024): Promise<T> {
    return this.withBodyBufferBudget(maxBytes, async () => {
      const body = new TextDecoder().decode(await this.readBodyBytes(maxBytes))
      try {
        return JSON.parse(body) as T
      } catch {
        throw new Error('Invalid JSON body')
      }
    })
  }

  async bodyText(maxBytes = 20 * 1024 * 1024): Promise<string> {
    return this.withBodyBufferBudget(maxBytes, async () => new TextDecoder().decode(await this.readBodyBytes(maxBytes)))
  }

  private async withBodyBufferBudget<T>(maxBytes: number, read: () => Promise<T>): Promise<T> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_BUFFERED_REQUEST_BODY_BYTES) {
      throw new Error('Request body is too large')
    }
    const contentLength = this.headers.get('content-length')
    if (contentLength !== null) {
      const declaredLength = Number(contentLength)
      if (Number.isSafeInteger(declaredLength) && declaredLength >= 0) {
        if (declaredLength > maxBytes) throw new Error('Request body is too large')
        this.reserveBodyBufferBudget(declaredLength)
      }
    }

    try {
      return await read()
    } finally {
      bufferedRequestBodyBudgetBytes -= this._reservedBodyBudgetBytes
      this._reservedBodyBudgetBytes = 0
    }
  }

  private reserveBodyBufferBudget(totalBytes: number): void {
    const weightedBytes = totalBytes * BUFFERED_BODY_OVERHEAD_FACTOR
    const additionalBytes = weightedBytes - this._reservedBodyBudgetBytes
    if (additionalBytes <= 0) return
    if (bufferedRequestBodyBudgetBytes + additionalBytes > MAX_BUFFERED_REQUEST_BODY_BYTES) {
      throw new Error('Concurrent request body buffering limit exceeded')
    }
    bufferedRequestBodyBudgetBytes += additionalBytes
    this._reservedBodyBudgetBytes = weightedBytes
  }

  private async readBodyBytes(maxBytes = 20 * 1024 * 1024): Promise<Uint8Array> {
    const declaredLength = Number(this.headers.get('content-length') || 0)
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new Error('Request body is too large')
    }

    if (!this.request.body) return new Uint8Array()
    const reader = this.request.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value)
        total += chunk.byteLength
        if (total > maxBytes) {
          await reader.cancel()
          throw new Error('Request body is too large')
        }
        try {
          this.reserveBodyBufferBudget(total)
        } catch (error) {
          try {
            await reader.cancel(error)
          } catch {
            // 停止操作尽力而为，流程已在拆解中。
          }
          throw error
        }
        chunks.push(chunk)
      }
    } finally {
      reader.releaseLock()
    }

    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return bytes
  }

  async formData(maxBytes = 20 * 1024 * 1024): Promise<FormData> {
    // Request.formData() does not expose a size limit. Buffer the request
    // through the same bounded reader first, then let the platform parse the
    // already-bounded multipart payload.
    return this.withBodyBufferBudget(maxBytes, async () => {
      const bytes = await this.readBodyBytes(maxBytes)
      const headers = new Headers(this.headers)
      headers.delete('content-length')
      return await new Request(this.request.url, {
        method: this.method,
        headers,
        body: bytes as unknown as BodyInit,
      }).formData()
    })
  }

  /**
   * Stream the body to disk without buffering it. Backup restores can reach
   * hundreds of MB; formData() would retain the original, parsed and Blob
   * copies at once and can OOM a small container. The caller cleans partial
   * files after a size-limit error.
   */
  async writeBodyToFile(destPath: string, maxBytes: number): Promise<number> {
    if (!this.request.body) throw new Error('Request body is empty')
    let total = 0
    const limiter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength
        if (total > maxBytes) {
          controller.error(new Error('Request body is too large'))
          return
        }
        controller.enqueue(chunk)
      },
    })
    await Bun.write(destPath, this.request.body.pipeThrough(limiter))
    return total
  }

  json(data: unknown, status = 200, headers?: HeadersInit): Response {
    return Response.json(data, {
      status,
      headers,
    })
  }

  /** Unified error shape: `code` mirrors the HTTP status and `message` is user-facing. */
  fail(status: number, message: string, extra?: Record<string, unknown>, headers?: HeadersInit): Response {
    return this.json({ code: status, message, success: false, ...extra }, status, headers)
  }

  text(content: string, status = 200, headers?: HeadersInit): Response {
    return new Response(content, {
      status,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        ...headers,
      },
    })
  }

  html(content: string, status = 200, headers?: HeadersInit): Response {
    return new Response(content, {
      status,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        ...headers,
      },
    })
  }

  redirect(url: string, status: 301 | 302 | 307 | 308 = 302): Response {
    return new Response(null, {
      status,
      headers: {
        Location: url,
      },
    })
  }

  /** Serve Bun.file with Range support and MIME detection. */
  file(filePath: string, options?: { status?: number; headers?: HeadersInit }): Response {
    const bunFile = Bun.file(path.resolve(filePath))
    return new Response(bunFile, {
      status: options?.status ?? 200,
      headers: options?.headers,
    })
  }

  empty(status = 204, headers?: HeadersInit): Response {
    return new Response(null, {
      status,
      headers,
    })
  }
}
