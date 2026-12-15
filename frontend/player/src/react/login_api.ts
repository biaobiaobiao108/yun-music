import { requestJson } from './data/request'

/**
 * The three calls the standalone login page needs.
 *
 * Importing playerApi here pulled the whole player API surface (and its
 * storage/session helpers) into a 219KB login bundle whose only job is
 * check-config, verify-session, and submit-password. Tree-shaking cannot
 * drop the rest because playerApi is one object literal.
 */
export const loginApi = {
  config: () => requestJson<{ 'player.enableAuth'?: boolean }>('/api/music/config'),
  verify: () => requestJson<{ valid: boolean }>('/api/music/auth/verify'),
  login: (password: string) =>
    requestJson<{ success: boolean }>('/api/music/auth', { method: 'POST', body: JSON.stringify({ password }) }),
}
