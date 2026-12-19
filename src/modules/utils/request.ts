import { debugRequest } from './env'
import { requestMsg } from './message'
import { bHh } from './musicSdk/options'
import { acquireBufferedRequestBudget, type BufferedRequestLease } from '@/server/resourceBudget'
import { isPrivateAddress, isSyntheticDnsAddress } from '@/server/networkSecurity'
import dns from 'node:dns/promises'

const defaultHeaders: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
}

export interface HttpOptions extends Record<string, any> {
  method?: string
  headers?: Record<string, any>
  body?: any
  form?: any
  formData?: any
  format?: string
  timeout?: number
  signal?: AbortSignal
  /** Maximum response size retained in memory for one upstream API call. */
  maxBytes?: number
  json?: boolean
  jsonpCallback?: string
}

export interface HttpPromiseObject<T = any> {
  isCancelled: boolean
  cancelHttp: () => void
  promise: Promise<T>
  requestObj?: AbortController | null
  cancelFn?: ((reason?: any) => void) | null
}

type ResponseLike = {
  statusCode: number
  statusMessage: string
  headers: Record<string, string>
  raw: Buffer
}

type FetchResponse = ResponseLike & { body: any }

const hasHeader = (headers: Record<string, string>, name: string): boolean =>
  Object.keys(headers).some(key => key.toLowerCase() === name.toLowerCase())

const isBodyObject = (value: unknown): value is Record<string, unknown> =>
  !!value &&
  typeof value === 'object' &&
  !(value instanceof ArrayBuffer) &&
  !(value instanceof Uint8Array) &&
  !(value instanceof Blob) &&
  !(value instanceof URLSearchParams) &&
  !(value instanceof FormData)

const toFormBody = (value: Record<string, unknown>): URLSearchParams => {
  const params = new URLSearchParams()
  for (const [key, item] of Object.entries(value)) {
    if (Array.isArray(item)) {
      for (const nested of item) params.append(key, String(nested ?? ''))
    } else {
      params.append(key, String(item ?? ''))
    }
  }
  return params
}

const collectHeaders = (headers: Headers): Record<string, string> => {
  const result: Record<string, string> = {}
  headers.forEach((value, key) => {
    result[key.toLowerCase()] = value
  })
  return result
}

const parseBody = (raw: Buffer): any => {
  const text = raw.toString('utf8')
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

const createResponse = (
  statusCode: number,
  statusMessage: string,
  headers: Record<string, string>,
  raw: Buffer,
): FetchResponse => ({
  statusCode,
  statusMessage,
  headers,
  raw,
  body: parseBody(raw),
})

const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024
const MAX_ALLOWED_RESPONSE_BYTES = 50 * 1024 * 1024

const normalizeMaxResponseBytes = (value: unknown): number => {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0
    ? Math.min(Math.floor(parsed), MAX_ALLOWED_RESPONSE_BYTES)
    : DEFAULT_MAX_RESPONSE_BYTES
}

const normalizeTimeout = (value: unknown): number => {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(Math.floor(parsed), 5 * 60 * 1000) : 15_000
}

const readResponseBody = async (response: Response, maxBytes: number): Promise<Buffer> => {
  const declaredLength = Number(response.headers.get('content-length') || 0)
  if (declaredLength > maxBytes) {
    await response.body?.cancel()
    throw new Error('Remote response is too large')
  }
  if (!response.body) return Buffer.alloc(0)

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      received += value.byteLength
      if (received > maxBytes) {
        await reader.cancel('Remote response is too large')
        throw new Error('Remote response is too large')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks)
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

// Built-in sources only ever talk to these fixed qq/163 hosts over HTTPS.
// The allowlist plus TLS hostname verification bounds the SSRF surface even
// though this transport re-resolves DNS instead of pinning answers: a
// rebound private address cannot present a valid certificate for the host.
// Synthetic fake-IP answers (198.18.0.0/15 and mapped forms) are not private
// network targets — desktop proxy clients route them to the real host — so
// they stay allowed while genuine private answers are rejected. Redirects
// are followed manually for safe methods so every hop is re-validated.
const SDK_HOSTS = new Set([
  'c.y.qq.com',
  'i.y.qq.com',
  'interface.music.163.com',
  'interface3.music.163.com',
  'music.163.com',
  'u.y.qq.com',
  'y.gtimg.cn',
  'y.qq.com',
])

const assertSdkUrl = async (rawUrl: string): Promise<URL> => {
  const url = new URL(rawUrl)
  if (url.protocol !== 'https:' || url.username || url.password || !SDK_HOSTS.has(url.hostname)) {
    throw new Error('Only built-in music source hosts are permitted')
  }
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined
  const addresses = await Promise.race([
    dns.lookup(url.hostname, { all: true, verbatim: true }),
    new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => reject(new Error('Music source DNS lookup timed out')), 5_000)
      timeoutHandle.unref?.()
    }),
  ]).finally(() => {
    if (timeoutHandle) clearTimeout(timeoutHandle)
  })
  if (
    addresses.length === 0 ||
    addresses.some(address => isPrivateAddress(address.address) && !isSyntheticDnsAddress(address.address))
  ) {
    throw new Error('Private network URL is not allowed')
  }
  return url
}

const fetchResponse = async (url: string, options: RequestInit, maxBytes: number): Promise<FetchResponse> => {
  const method = String(options.method || 'GET').toUpperCase()
  let currentUrl = url
  for (let hop = 0; ; hop++) {
    const safeUrl = await assertSdkUrl(currentUrl)
    const response = await fetch(safeUrl, { ...options, redirect: 'manual' })
    const location = response.headers.get('location')
    if (!REDIRECT_STATUSES.has(response.status) || !location || (method !== 'GET' && method !== 'HEAD')) {
      const noBody = method === 'HEAD' || [204, 205, 304].includes(response.status)
      return createResponse(
        response.status,
        response.statusText,
        collectHeaders(response.headers),
        noBody ? Buffer.alloc(0) : await readResponseBody(response, maxBytes),
      )
    }
    if (hop >= 5) throw new Error('Too many redirects')
    currentUrl = new URL(location, safeUrl).href
  }
}

const buildBody = (options: HttpOptions, headers: Record<string, string>): BodyInit | undefined => {
  if (options.form != null) {
    if (!hasHeader(headers, 'content-type')) headers['Content-Type'] = 'application/x-www-form-urlencoded'
    return toFormBody(options.form)
  }
  if (options.formData != null) {
    if (options.formData instanceof FormData) return options.formData
    return toFormBody(options.formData)
  }

  const body = options.body ?? options.data
  if (body == null) return undefined
  if (isBodyObject(body)) {
    if (!hasHeader(headers, 'content-type')) headers['Content-Type'] = 'application/json'
    return JSON.stringify(body)
  }
  return body as BodyInit
}

const fetchData = async (
  url: string,
  method: string,
  { headers = {}, timeout = 15000, maxBytes, ...options }: HttpOptions,
  callback: (err: any, resp: FetchResponse | null, body: any) => void,
  controller = new AbortController(),
): Promise<FetchResponse> => {
  const requestHeaders: Record<string, string> = Object.assign({}, defaultHeaders, headers)
  if (requestHeaders[bHh]) {
    const path = url.replace(/^https?:\/\/[\w.:]+\//, '/')
    let s = Buffer.from(bHh, 'hex').toString()
    s = s.replace(s.substr(-1), '')
    s = Buffer.from(s, 'base64').toString()

    const v1 = '2050201'
    const v2 = '10'
    const v = v1
      .split('-')[0]
      .split('.')
      .map(n => (n.length < 3 ? n.padStart(3, '0') : n))
      .join('')
    const payload = Buffer.from(JSON.stringify(`${path}${v}`.match(/(?:\d\w)+/g), null, 1).concat(v)).toString('base64')
    requestHeaders[s] = `${Buffer.from(Bun.deflateSync(Buffer.from(payload))).toString('hex')}&${parseInt(v, 10)}${v2}`
    delete requestHeaders[bHh]
  }

  const normalizedMethod = String(method || 'get').toUpperCase()
  const body = ['GET', 'HEAD'].includes(normalizedMethod) ? undefined : buildBody(options, requestHeaders)
  const responseLimit = normalizeMaxResponseBytes(maxBytes)
  const timeoutMs = normalizeTimeout(timeout)
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined
  let callbackStarted = false
  let budgetLease: BufferedRequestLease | undefined
  try {
    timeoutHandle = setTimeout(() => controller.abort(), timeoutMs)
    timeoutHandle.unref?.()
    budgetLease = await acquireBufferedRequestBudget(
      normalizedMethod === 'HEAD' ? 1024 : responseLimit,
      controller.signal,
    )
    const response = await fetchResponse(
      url,
      {
        method: normalizedMethod,
        headers: requestHeaders,
        body,
        signal: controller.signal,
      },
      Math.min(responseLimit, budgetLease.maxBytes),
    )
    callbackStarted = true
    callback(null, response, response.body)
    return response
  } catch (error) {
    if (!callbackStarted) callback(error, null, null)
    throw error
  } finally {
    budgetLease?.release()
    if (timeoutHandle) clearTimeout(timeoutHandle)
  }
}

const buildHttpPromise = <T = any>(url: string, options: HttpOptions): HttpPromiseObject<T> => {
  const controller = new AbortController()
  const abortFromCaller = () => controller.abort()
  if (options.signal?.aborted) abortFromCaller()
  else options.signal?.addEventListener('abort', abortFromCaller, { once: true })
  const obj: HttpPromiseObject<T> = {
    isCancelled: false,
    requestObj: controller,
    cancelHttp: () => {
      if (obj.isCancelled) return
      obj.isCancelled = true
      controller.abort()
      if (obj.cancelFn) obj.cancelFn(new Error(requestMsg.cancelRequest))
      obj.cancelFn = null
      obj.requestObj = null
    },
    promise: Promise.resolve() as Promise<T>,
  }

  obj.promise = new Promise<T>((resolve, reject) => {
    obj.cancelFn = reject
    if (debugRequest) console.log(`\n---send request------${url}------------`)
    void fetchData(
      url,
      options.method || 'get',
      options,
      (err, _resp, body) => {
        if (debugRequest) console.log(`\n---response------${url}------------\n`, body)
        if (err) {
          reject(err)
          return
        }
        resolve(_resp as T)
      },
      controller,
    )
      .catch(() => undefined)
      .finally(() => {
        options.signal?.removeEventListener('abort', abortFromCaller)
        obj.requestObj = null
        obj.cancelFn = null
      })
  })
  return obj
}

export const httpFetch = <T = any>(url: string, options: HttpOptions = { method: 'get' }): HttpPromiseObject<T> => {
  const requestObj = buildHttpPromise<T>(url, options)
  requestObj.promise = requestObj.promise.catch((err: any) => {
    if (err?.message === 'socket hang up') return Promise.reject(new Error(requestMsg.unachievable))
    if (err?.name === 'AbortError') {
      if (options.signal?.aborted) return Promise.reject(err)
      return Promise.reject(new Error(requestMsg.timeout))
    }
    switch (err?.code) {
      case 'ETIMEDOUT':
      case 'ESOCKETTIMEDOUT':
        return Promise.reject(new Error(requestMsg.timeout))
      case 'ENOTFOUND':
        return Promise.reject(new Error(requestMsg.notConnectNetwork))
      default:
        return Promise.reject(err)
    }
  }) as Promise<T>
  return requestObj
}
