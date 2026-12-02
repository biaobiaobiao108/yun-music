import http from 'node:http'
import https from 'node:https'
import type { SafeRemoteHttpUrl } from '../networkSecurity'

// Each pool is tied to the complete DNS snapshot validated for this request.
// A socket opened for an older DNS answer must never bypass a newer validation.
const agents = new Map<string, http.Agent>()
const MAX_POOLS = 64

export const getPinnedDownloadAgent = (url: SafeRemoteHttpUrl): http.Agent | false => {
  const key = JSON.stringify([url.origin, url.validatedAddresses])
  const existing = agents.get(key)
  if (existing) {
    agents.delete(key)
    agents.set(key, existing)
    return existing
  }
  if (agents.size >= MAX_POOLS) {
    const idle = [...agents].find(
      ([, agent]) =>
        Object.values(agent.sockets).every(sockets => !sockets?.length) &&
        Object.values(agent.requests).every(requests => !requests?.length),
    )
    if (!idle) return false
    agents.delete(idle[0])
    idle[1].destroy()
  }
  const options = { keepAlive: true, maxSockets: 8, maxFreeSockets: 4, timeout: 30_000 }
  const agent = url.protocol === 'https:' ? new https.Agent(options) : new http.Agent(options)
  agents.set(key, agent)
  return agent
}
