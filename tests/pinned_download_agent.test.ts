import { expect, test } from 'bun:test'
import http from 'node:http'
import type { LookupFunction } from 'node:net'
import type { SafeRemoteHttpUrl } from '@/server/networkSecurity'
import { getPinnedDownloadAgent } from '@/server/services/pinnedDownloadAgent'

test('reuses completed downloads only for the same validated DNS snapshot', async () => {
  const server = http.createServer((_request, response) => response.end('audio'))
  let connections = 0
  server.on('connection', () => connections++)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as import('node:net').AddressInfo).port
  const lookup = ((_hostname: string, options: any, callback: any) => {
    if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }])
    else callback(null, '127.0.0.1', 4)
  }) as LookupFunction
  const target = (validatedAddresses: string) =>
    Object.assign(new URL(`http://download.example:${port}/audio`), { lookup, validatedAddresses }) as SafeRemoteHttpUrl
  const read = (url: SafeRemoteHttpUrl) =>
    new Promise<void>((resolve, reject) => {
      http
        .get(url, { lookup: url.lookup, agent: getPinnedDownloadAgent(url) }, response => {
          response.resume()
          response.on('end', resolve)
          response.on('error', reject)
        })
        .on('error', reject)
    })
  try {
    await read(target('4:8.8.8.8'))
    await read(target('4:8.8.8.8'))
    expect(connections).toBe(1)
    await read(target('4:1.1.1.1'))
    expect(connections).toBe(2)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
