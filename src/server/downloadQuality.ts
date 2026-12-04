export const DOWNLOAD_QUALITY_PRIORITY = [
  'master',
  'atmos_plus',
  'atmos',
  'hires',
  'flac24bit',
  'flac',
  '320k',
  '192k',
  '128k',
] as const

export const getDownloadQualityCandidates = (requestedQuality: string) => {
  const index = DOWNLOAD_QUALITY_PRIORITY.indexOf(requestedQuality as (typeof DOWNLOAD_QUALITY_PRIORITY)[number])
  if (index < 0) return [requestedQuality]
  return DOWNLOAD_QUALITY_PRIORITY.slice(index)
}
