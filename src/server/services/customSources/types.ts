export interface CustomSourceEntry {
  id: string
  name?: string
  version?: string
  author?: string
  description?: string
  homepage?: string
  size?: number
  supportedSources?: string[]
  enabled?: boolean
  sourceUrl?: string
  uploadTime?: string
  owner?: string
  isPublic?: boolean
  canUpdate?: boolean
  status?: string
  error?: string
  [key: string]: unknown
}
