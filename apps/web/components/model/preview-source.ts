import type { ModelPreviewStatus } from '@pb/core'

/**
 * A photo someone chose beats artwork, and artwork beats a render. A status
 * update may supply a render, but must never replace either.
 */
export function previewSource(
  selected: {
    previewPhotoId?: string | null
    previewImageFileId?: string | null
    thumbFileId?: string | null
    thumbKey?: string | null
  },
  status?: ModelPreviewStatus,
): string | null {
  const photoId = selected.previewPhotoId || status?.previewPhotoId
  if (photoId) return `/api/photos/${photoId}/thumb`
  const imageId = selected.previewImageFileId || status?.previewImageFileId
  if (imageId) return `/api/files/${imageId}/raw?inline=1`
  const thumbnailId = selected.thumbFileId || status?.thumbFileId
  if (!thumbnailId) return null
  const key = selected.thumbFileId ? selected.thumbKey : status?.thumbKey
  return `/api/files/${thumbnailId}/thumb${key ? `?v=${encodeURIComponent(key)}` : ''}`
}
