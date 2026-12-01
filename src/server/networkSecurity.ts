import dns from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { HttpProxyAgent } from 'http-proxy-agent'
import { SocksProxyAgent } from 'socks-proxy-agent'
import { Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import { isIP, type LookupFunction } from 'node:net'
import { acquireBufferedRequestBudget, type BufferedRequestLease } from './resourceBudget'

const ipv4ToNumber = (value: string): number | null => {
  const parts = value.split('.')
  if (parts.length !== 4 || parts.some(part => !/^\d{1,3}$/.test(part))) return null
  const nums = parts.map(Number)
  if (nums.some(num => num > 255)) return null
  return (((nums[0] * 256 + nums[1]) * 256 + nums[2]) * 256 + nums[3]) >>> 0
}

const isPrivateIpv4 = (value: string): boolean => {
  const number = ipv4ToNumber(value)
  if (number == null) return false
  const ranges: Array<[number, number]> = [
    [0x00000000, 0x00ffffff], // current network / "this" host
    [0x0a000000, 0x0affffff], // RFC1918
    [0x64400000, 0x647fffff], // carrier-grade NAT
    [0x7f000000, 0x7fffffff], // loopback
    [0xa9fe0000, 0xa9feffff], // link-local
    [0xac100000, 0xac1fffff], // RFC1918
    [0xc0000000, 0xc00000ff], // IETF protocol assignments
    [0xc0000200, 0xc00002ff], // TEST-NET-1
    [0xc0586300, 0xc05863ff], // 6to4 relay anycast
    [0xc0a80000, 0xc0a8ffff], // RFC1918
    [0xc6120000, 0xc613ffff], // benchmarking
    [0xc6336400, 0xc63364ff], // TEST-NET-2
    [0xcb007100, 0xcb0071ff], // TEST-NET-3
    [0xe0000000, 0xffffffff], // multicast and reserved
  ]
  return ranges.some(([start, end]) => number >= start && number <= end)
}

const ipv4FromHextets = (high: number, low: number): string => `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`

const parseIpv6Hextets = (value: string): number[] | null => {
  const address = value
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]
  const halves = address.split('::')
  if (halves.length > 2) return null

  const parsePart = (part: string): string[] => (part ? part.split(':') : [])
  let left = parsePart(halves[0] || '')
  const right = parsePart(halves[1] || '')
  const dottedIndex = (right.length ? right : left).findIndex(part => part.includes('.'))
  if (dottedIndex >= 0) {
    const groups = right.length ? right : left
    const dotted = groups[dottedIndex]
    const octets = dotted.split('.')
    if (octets.length !== 4 || octets.some(octet => !/^\d{1,3}$/.test(octet))) return null
    const nums = octets.map(Number)
    if (nums.some(octet => octet > 255)) return null
    groups.splice(dottedIndex, 1, ((nums[0] << 8) | nums[1]).toString(16), ((nums[2] << 8) | nums[3]).toString(16))
    if (right.length) right.splice(0, right.length, ...groups)
    else left = groups
  }

  const missing = 8 - left.length - right.length
  if (missing < 0) return null
  const parts = [...left, ...Array.from({ length: missing }, () => '0'), ...right]
  if (parts.length !== 8 || parts.some(part => !/^[\da-f]{1,4}$/.test(part))) return null
  return parts.map(part => Number.parseInt(part, 16))
}

const hasPrivateEmbeddedIpv4 = (value: string): boolean => {
  let normalized: string
  try {
    // Canonicalize expanded and dotted IPv4-mapped IPv6 forms alike.
    normalized = new URL(`http://[${value.replace(/^\[|\]$/g, '').split('%')[0]}]/`).hostname.slice(1, -1)
  } catch {
    return true
  }
  const hextets = parseIpv6Hextets(normalized)
  if (!hextets) return true

  const lastTwoPrivate = isPrivateIpv4(ipv4FromHextets(hextets[6], hextets[7]))
  // IPv4-mapped and IPv4-translated forms. Some platforms accept multiple
  // zero-filled variants, so check the known 96-bit prefixes rather than one
  // textual spelling.
  for (let prefixLength = 3; prefixLength <= 5; prefixLength++) {
    if (hextets.slice(0, prefixLength).every(part => part === 0) && hextets[prefixLength] === 0xffff && lastTwoPrivate)
      return true
  }

  // IPv4-compatible ::/96.
  if (hextets.slice(0, 6).every(part => part === 0) && lastTwoPrivate) return true

  // NAT64 well-known prefix 64:ff9b::/96.
  if (hextets[0] === 0x0064 && hextets[1] === 0xff9b && hextets.slice(2, 6).every(part => part === 0) && lastTwoPrivate)
    return true

  // 6to4 embeds the IPv4 address in the second and third hextets.
  if (hextets[0] === 0x2002 && isPrivateIpv4(ipv4FromHextets(hextets[1], hextets[2]))) return true

  // Teredo obfuscates the client's IPv4 address in the final two hextets.
  if (hextets[0] === 0x2001 && hextets[1] === 0) {
    const clientHigh = ~hextets[6] & 0xffff
    const clientLow = ~hextets[7] & 0xffff
    if (isPrivateIpv4(ipv4FromHextets(clientHigh, clientLow))) return true
  }

  return (
    normalized === '::' ||
    normalized === '::1' ||
    normalized.startsWith('fc') ||
    normalized.startsWith('fd') ||
    /^fe[89ab]/.test(normalized) ||
    normalized.startsWith('ff')
  )
}

const isPrivateIpv6 = (value: string): boolean => hasPrivateEmbeddedIpv4(value)

// Some desktop proxy clients use RFC 2544 benchmarking IPv4 addresses and a
// fixed ULA IPv6 prefix as synthetic DNS answers. They are not routable
// addresses of the requested host, but the proxy still needs to see the
// original hostname in order to route the request. Keep these values separate
// from real private addresses so normal DNS-rebinding protection remains in
// place for LAN and loopback targets.
const isSyntheticDnsAddress = (value: string): boolean => {
  const number = ipv4ToNumber(value)
  if (number != null) return number >= 0xc6120000 && number <= 0xc613ffff

  const normalized = value
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]
  // RFC 5180's 2001:2::/48 benchmarking prefix is another synthetic DNS
  // answer used by some desktop proxy resolvers alongside 198.18.0.0/15.
  if (/^2001:2:(?::|0(?::|$))/.test(normalized)) return true
  if (normalized.startsWith('fdfe:dcba:9876:')) return true

  // Some resolvers encode the same RFC 2544 fake IPv4 address as
  // `::ffff:0:c612:56` instead of the usual `::ffff:c612:56`. Decode both
  // forms so a synthetic IPv6 companion does not make an otherwise valid
  // public hostname look like a real private-network target.
  const mapped = normalized.match(/^::ffff:(?:0:)?([\da-f]{1,4}):([\da-f]{1,4})$/)
  if (!mapped) return false
  const high = parseInt(mapped[1], 16)
  const low = parseInt(mapped[2], 16)
  return isSyntheticDnsAddress(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`)
}

export const isPrivateAddress = (value: string): boolean => {
  if (isIP(value) === 4) return isPrivateIpv4(value)
  return isPrivateIpv6(value)
}

/**
 * Outbound proxy addresses may be hostnames. They cannot be resolved during
 * synchronous config validation, so reject obvious local names here and let
 * the proxy resolve dotted public hostnames. IP literals keep the full private
 * range check. ALLOW_PRIVATE_PROXY=1 is handled by the caller.
 */
export const isPrivateProxyTarget = (hostname: string): boolean => {
  const normalized = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
  if (isIP(normalized) !== 0) return isPrivateAddress(normalized)
  return (
    normalized === 'localhost' ||
    normalized === 'local' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local') ||
    normalized.endsWith('.lan') ||
    normalized.endsWith('.internal') ||
    normalized.endsWith('.intranet') ||
    normalized.endsWith('.home') ||
    normalized.endsWith('.corp') ||
    !normalized.includes('.')
  )
}

/** Validate a proxy URL against private/loopback targets, including DNS resolution for hostnames. */
export const assertSafeProxyAddress = async (proxyUrl: string): Promise<void> => {
  if (process.env.ALLOW_PRIVATE_PROXY === '1') return
  const parsed = new URL(proxyUrl)
  const hostname = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
  if (isPrivateProxyTarget(hostname)) {
    throw new Error('不允许使用本地或内网代理地址')
  }
  if (isIP(hostname) !== 0) return
  const records = await dns.lookup(hostname, { all: true, verbatim: true })
  if (records.length === 0 || records.some(entry => isPrivateAddress(entry.address))) {
    throw new Error('不允许使用解析到内网或本地地址的代理域名')
  }
}

/** Return the configured global proxy, if enabled. */
export const getConfiguredOutboundProxy = (): string | null => {
  const config = global.lx?.config as unknown as Record<string, unknown> | undefined
  if (!config?.['proxy.all.enabled']) return null
  const address = String(config['proxy.all.address'] || '').trim()
  return address || null
}

/** True when a global outbound proxy is configured, i.e. fake-ip DNS is in play. */
const isOutboundProxyConfigured = (): boolean => Boolean(getConfiguredOutboundProxy())

const isBlockedHostname = (hostname: string): boolean => {
  const normalized = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
  return normalized === 'localhost' || normalized.endsWith('.localhost') || normalized === 'local'
}

export type SafeRemoteHttpUrl = URL & {
  lookup: LookupFunction
  /** Proxy may resolve the target only for literal IPs or synthetic fake-IP DNS. */
  proxyTargetResolutionSafe?: boolean
}

export interface SafeRemoteFetchOptions extends Omit<RequestInit, 'redirect'> {
  /** Caller may hold this through parsing/callback dispatch to avoid nested reservations. */
  budgetLease?: BufferedRequestLease
  /** Proxy override; otherwise the configured global proxy is used. */
  proxy?: string
  /** 限制响应体大小，避免远端响应造成内存放大。 */
  maxBytes?: number
  /** 只需要状态与响应头时关闭连接并丢弃响应体。 */
  discardResponseBody?: boolean
  /** 仅在调用方没有提供 signal 时生效。 */
  timeoutMs?: number
}

/**
 * Create an agent for streaming Node HTTP requests. Proxy resolution is only
 * safe for IP literals and fake-IP DNS answers, matching fetchSafeRemote.
 */
export const createSafeRemoteProxyAgent = (
  safeUrl: SafeRemoteHttpUrl,
  proxyOverride?: string | null,
): http.Agent | null => {
  const proxyAddress = proxyOverride === undefined ? getConfiguredOutboundProxy() : proxyOverride?.trim() || null
  if (!proxyAddress) return null
  if (safeUrl.proxyTargetResolutionSafe !== true) {
    throw new Error('全局代理无法安全地重新解析该域名；请使用 fake-IP DNS 或关闭全局代理')
  }

  const proxyUrl = new URL(proxyAddress)
  if (proxyUrl.protocol.startsWith('socks')) {
    if (proxyUrl.protocol === 'socks4:' && isIP(safeUrl.hostname) === 0) {
      throw new Error('SOCKS4 代理无法安全地解析 fake-IP 域名；请使用 SOCKS5 或关闭全局代理')
    }
    // SOCKS5's default URL scheme performs a local DNS lookup. Use its remote
    // DNS mode so the proxy resolves the validated original hostname.
    if (proxyUrl.protocol === 'socks5:' && isIP(safeUrl.hostname) === 0) proxyUrl.protocol = 'socks:'
    return new SocksProxyAgent(proxyUrl)
  }

  return safeUrl.protocol === 'https:' ? new HttpsProxyAgent(proxyUrl) : new HttpProxyAgent(proxyUrl)
}

const DEFAULT_REMOTE_RESPONSE_BYTES = 10 * 1024 * 1024
const MAX_REMOTE_RESPONSE_BYTES = 50 * 1024 * 1024
const REMOTE_DNS_TIMEOUT_MS = 5_000
const MAX_REMOTE_ADDRESS_ATTEMPTS = 8
const RETRYABLE_CONNECTION_ERRORS = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EPIPE',
  'ERR_SOCKET_CLOSED',
])

const normalizeRemoteResponseLimit = (value: unknown): number => {
  try {
    const parsed = Number(value)
    if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_REMOTE_RESPONSE_BYTES
    return Math.min(Math.floor(parsed), MAX_REMOTE_RESPONSE_BYTES)
  } catch {
    return DEFAULT_REMOTE_RESPONSE_BYTES
  }
}

const normalizeRemoteTimeout = (value: unknown): number => {
  try {
    const parsed = Number(value)
    if (!Number.isFinite(parsed) || parsed <= 0) return 15_000
    return Math.min(Math.floor(parsed), 5 * 60 * 1000)
  } catch {
    return 15_000
  }
}

type ResolvedRemoteAddress = { address: string; family: number }

const pinnedLookup =
  (hostname: string, addresses: readonly ResolvedRemoteAddress[]): LookupFunction =>
  (requestedHostname, options, callback) => {
    const family = Number(options.family) || 0
    const candidates = addresses.filter(address => !family || address.family === family)
    if (requestedHostname !== hostname || candidates.length === 0) {
      callback(new Error('No validated address for requested host'), '', 0)
      return
    }
    if (options.all) callback(null, candidates)
    else callback(null, candidates[0].address, candidates[0].family)
  }

const lookupRemoteAddresses = async (hostname: string): Promise<ResolvedRemoteAddress[]> => {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      dns.lookup(hostname, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error('Remote DNS lookup timed out')), REMOTE_DNS_TIMEOUT_MS)
        timeoutHandle.unref?.()
      }),
    ])
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle)
  }
}

const responseHeaderEntries = (headers: http.IncomingHttpHeaders): Headers => {
  const result = new Headers()
  for (const [name, value] of Object.entries(headers)) {
    if (Array.isArray(value)) {
      for (const item of value) result.append(name, item)
    } else if (value !== undefined) {
      result.set(name, String(value))
    }
  }
  return result
}

const MAX_REMOTE_REQUEST_BODY_BYTES = 16 * 1024 * 1024

const bodyToBuffer = async (body: BodyInit | null | undefined): Promise<Buffer | undefined> => {
  if (body == null) return undefined
  if (typeof body === 'string') return Buffer.from(body)
  if (body instanceof Uint8Array) return Buffer.from(body)
  if (body instanceof ArrayBuffer) return Buffer.from(new Uint8Array(body))
  if (body instanceof URLSearchParams) return Buffer.from(body.toString())
  if (body instanceof Blob) return Buffer.from(await body.arrayBuffer())
  if (body instanceof ReadableStream) {
    const reader = body.getReader()
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          totalBytes += value.byteLength
          if (totalBytes > MAX_REMOTE_REQUEST_BODY_BYTES) {
            throw new Error('Remote request body exceeds maximum allowed size')
          }
          chunks.push(value)
        }
      }
      return Buffer.concat(chunks)
    } finally {
      reader.releaseLock()
    }
  }
  throw new Error('Unsupported remote request body')
}

const responseBody = (body: Uint8Array): BodyInit => body as unknown as BodyInit

const hasNoResponseBody = (method: string, status: number): boolean =>
  method.toUpperCase() === 'HEAD' || [204, 205, 304].includes(status)

const responseDecoders = (encoding: string | undefined): Transform[] => {
  const codings = (encoding || '')
    .split(',')
    .map(value => value.trim().toLowerCase())
    .filter(Boolean)
  return codings.reverse().flatMap(coding => {
    if (coding === 'identity') return []
    if (coding === 'gzip' || coding === 'x-gzip') return [createGunzip()]
    if (coding === 'deflate') return [createInflate()]
    if (coding === 'br') return [createBrotliDecompress()]
    throw new Error(`Unsupported remote content encoding: ${coding}`)
  })
}

/** Use a pinned local DNS result directly, or let a configured proxy resolve an approved target. */
const fetchSafeRemoteTransport = async (
  safeUrl: SafeRemoteHttpUrl,
  options: SafeRemoteFetchOptions = {},
): Promise<Response> => {
  if (options.proxy) {
    const proxyAgent = createSafeRemoteProxyAgent(safeUrl, options.proxy)
    if (!proxyAgent) throw new Error('Outbound proxy is not configured')
    return fetchPinnedRemote(safeUrl, options, safeUrl.lookup, () => {}, proxyAgent)
  }

  const hostname = safeUrl.hostname.replace(/^\[|\]$/g, '')
  const method = String(options.method || 'GET').toUpperCase()
  let lookups = [safeUrl.lookup]
  if (method === 'GET' || method === 'HEAD') {
    // Read the validated DNS snapshot, never resolve again during failover.
    const addresses = await new Promise<ResolvedRemoteAddress[]>((resolve, reject) => {
      safeUrl.lookup(hostname, { all: true }, (error, address, family) => {
        if (error) reject(error)
        else resolve(typeof address === 'string' ? [{ address, family: Number(family) }] : address)
      })
    })
    const unique = new Map(addresses.map(address => [`${address.family}:${address.address}`, address]))
    lookups = [...unique.values()]
      .slice(0, MAX_REMOTE_ADDRESS_ATTEMPTS)
      .map(address => pinnedLookup(hostname, [address]))
    if (lookups.length === 0) throw new Error('No validated address for requested host')
  }

  for (let attempt = 0; ; attempt++) {
    options.signal?.throwIfAborted()
    let receivedHeaders = false
    try {
      return await fetchPinnedRemote(safeUrl, options, lookups[attempt], () => {
        receivedHeaders = true
      })
    } catch (error) {
      // A response, even an HTTP error, means the request reached the server.
      // Only replay safe reads that failed before headers, within the original
      // request's signal/deadline and buffered-response reservation.
      const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined
      if (
        options.signal?.aborted ||
        receivedHeaders ||
        attempt + 1 >= lookups.length ||
        !code ||
        !RETRYABLE_CONNECTION_ERRORS.has(code)
      )
        throw error
    }
  }
}

const fetchPinnedRemote = async (
  safeUrl: SafeRemoteHttpUrl,
  options: SafeRemoteFetchOptions,
  lookup: LookupFunction,
  onHeaders: () => void,
  proxyAgent?: http.Agent,
): Promise<Response> => {
  const { method = 'GET', headers: inputHeaders, body: inputBody, signal, discardResponseBody } = options
  const maxBytes = normalizeRemoteResponseLimit(options.maxBytes)
  const timeoutMs = normalizeRemoteTimeout(options.timeoutMs)
  const normalizedMethod = String(method).toUpperCase()
  const requestHostname = safeUrl.hostname.replace(/^\[|\]$/g, '')
  const formDataRequest =
    !['GET', 'HEAD'].includes(normalizedMethod) && typeof FormData !== 'undefined' && inputBody instanceof FormData
      ? new Request('http://remote.invalid/', { method: normalizedMethod, body: inputBody })
      : null
  const body = ['GET', 'HEAD'].includes(normalizedMethod)
    ? undefined
    : formDataRequest
      ? Buffer.from(await formDataRequest.arrayBuffer())
      : await bodyToBuffer(inputBody)
  const requestHeaders = new Headers(inputHeaders)
  if (body && formDataRequest && !requestHeaders.has('content-type')) {
    const contentType = formDataRequest.headers.get('content-type')
    if (contentType) requestHeaders.set('content-type', contentType)
  }
  if (body && !requestHeaders.has('content-length')) requestHeaders.set('content-length', String(body.byteLength))

  const requestModule = safeUrl.protocol === 'https:' ? https : http
  return await new Promise<Response>((resolve, reject) => {
    let settled = false
    let response: http.IncomingMessage | null = null

    const finish = (callback: () => void): void => {
      if (settled) return
      settled = true
      if (signal) signal.removeEventListener('abort', onAbort)
      callback()
    }

    const fail = (error: unknown): void => {
      finish(() => {
        response?.destroy()
        request.destroy()
        reject(error instanceof Error ? error : new Error(String(error)))
      })
    }

    const onAbort = (): void => {
      request?.destroy(new Error('Remote request aborted'))
      response?.destroy()
      fail(new Error('Remote request aborted'))
    }

    const request = requestModule.request(
      {
        protocol: safeUrl.protocol,
        hostname: requestHostname,
        port: safeUrl.port || undefined,
        path: `${safeUrl.pathname}${safeUrl.search}`,
        method: normalizedMethod,
        headers: Object.fromEntries(requestHeaders.entries()),
        ...(proxyAgent ? { agent: proxyAgent } : { lookup, agent: false }),
      },
      incomingResponse => {
        response = incomingResponse
        onHeaders()
        const status = incomingResponse.statusCode || 0
        const headers = responseHeaderEntries(incomingResponse.headers)
        if (discardResponseBody || hasNoResponseBody(normalizedMethod, status)) {
          incomingResponse.destroy()
          finish(() =>
            resolve(
              new Response(null, {
                status,
                statusText: incomingResponse.statusMessage || '',
                headers,
              }),
            ),
          )
          return
        }
        const declaredLength = Number(incomingResponse.headers['content-length'] || 0)
        if (declaredLength > maxBytes) {
          fail(new Error('Remote response is too large'))
          incomingResponse.destroy()
          request.destroy()
          return
        }

        let decoders: Transform[]
        try {
          decoders = responseDecoders(incomingResponse.headers['content-encoding'])
        } catch (error) {
          fail(error)
          incomingResponse.destroy()
          request.destroy()
          return
        }
        const chunks: Buffer[] = []
        let received = 0
        let decodedBytes = 0
        const wireLimit = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            received += chunk.byteLength
            callback(received > maxBytes ? new Error('Remote response is too large') : null, chunk)
          },
        })
        const collector = new Writable({
          write(chunk: Buffer, _encoding, callback) {
            decodedBytes += chunk.byteLength
            if (decodedBytes > maxBytes) {
              callback(new Error('Remote response is too large'))
              return
            }
            chunks.push(chunk)
            callback()
          },
        })
        // Stream decompression enforces both wire and decoded limits without first
        // materializing an unbounded expanded response in memory.
        void pipeline([incomingResponse, wireLimit, ...decoders, collector])
          .then(() => {
            headers.delete('content-length')
            if (decoders.length) headers.delete('content-encoding')
            finish(() =>
              resolve(
                new Response(responseBody(Buffer.concat(chunks)), {
                  status,
                  statusText: incomingResponse.statusMessage || '',
                  headers,
                }),
              ),
            )
          })
          .catch(fail)
      },
    )

    request.on('error', error => {
      proxyAgent?.destroy()
      fail(error)
    })
    request.setTimeout(Math.max(1, timeoutMs), () => {
      request.destroy(new Error('Remote request timed out'))
      fail(new Error('Remote request timed out'))
    })
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    request.end(body)
  })
}

export const fetchSafeRemote = async (
  safeUrl: SafeRemoteHttpUrl,
  options: SafeRemoteFetchOptions = {},
): Promise<Response> => {
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(normalizeRemoteTimeout(options.timeoutMs))])
    : AbortSignal.timeout(normalizeRemoteTimeout(options.timeoutMs))
  const { budgetLease: supplied, ...transportOptions } = options
  const proxy = options.proxy ?? getConfiguredOutboundProxy() ?? undefined
  const noBody = options.discardResponseBody || String(options.method || 'GET').toUpperCase() === 'HEAD'
  const lease =
    supplied ||
    (await acquireBufferedRequestBudget(noBody ? 1024 : normalizeRemoteResponseLimit(options.maxBytes), signal))
  try {
    signal.throwIfAborted()
    return await fetchSafeRemoteTransport(safeUrl, {
      ...transportOptions,
      ...(proxy ? { proxy } : {}),
      signal,
      maxBytes: Math.min(normalizeRemoteResponseLimit(options.maxBytes), lease.maxBytes),
    })
  } finally {
    if (!supplied) lease.release()
  }
}

/** Validate once and pin the connection to these addresses, keeping Host/TLS hostname intact. */
export const assertSafeRemoteHttpUrl = async (rawUrl: string): Promise<SafeRemoteHttpUrl> => {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 4096) {
    throw new Error('Invalid remote URL')
  }
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error('Invalid remote URL')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Only public HTTP(S) URLs are allowed')
  }
  if (isBlockedHostname(url.hostname)) throw new Error('Private network URL is not allowed')

  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const hostnameIsIpLiteral = isIP(hostname) !== 0
  const addresses = await lookupRemoteAddresses(hostname)
  const hasPrivateAddress = addresses.some(
    address => isPrivateAddress(address.address) || isSyntheticDnsAddress(address.address),
  )
  // Fake-ip answers (198.18/15 & friends) only make sense when the connection
  // is handed to a configured proxy, which then resolves the real host. In
  // direct mode nothing routes those prefixes, so accepting them was pure
  // filter bypass.
  const onlySyntheticAddresses =
    isOutboundProxyConfigured() &&
    !hostnameIsIpLiteral &&
    addresses.length > 0 &&
    addresses.every(address => isSyntheticDnsAddress(address.address))
  if (addresses.length === 0 || (hasPrivateAddress && !onlySyntheticAddresses)) {
    throw new Error('Private network URL is not allowed')
  }
  const validatedAddresses = onlySyntheticAddresses
    ? [...addresses].sort((left, right) => Number(right.family === 4) - Number(left.family === 4))
    : addresses
  return Object.assign(url, {
    lookup: pinnedLookup(hostname, validatedAddresses),
    // With a real hostname, Bun's proxy transport would resolve it independently
    // and could reach a private address even though local DNS returned a public
    // one. Keep fake-IP compatibility: the configured proxy must resolve the
    // original hostname because the synthetic address is not the target.
    proxyTargetResolutionSafe: hostnameIsIpLiteral || onlySyntheticAddresses,
  })
}
