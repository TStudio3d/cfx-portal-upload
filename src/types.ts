export interface ReUploadResponse {
  asset_id: number
  version_id: number
  errors?: unknown
}

export interface UploadPart {
  part_number: number
  url: string
  byte_range_start: number
  byte_range_end: number // exclusive
}

export interface BeginUploadResponse {
  parts: UploadPart[]
}

export interface UploadedPart {
  part_number: number
  etag: string
}

export interface Asset {
  id: number
  name: string
}

export interface AssetVersion {
  id: number
  version: string
  state: string
  created_at: string
  changelog: string
  is_release_candidate: boolean
}

export interface AssetDetail {
  id: number
  name: string
  state: string
  versions: AssetVersion[]
}

export interface SearchResponse {
  items: Asset[]
}

export interface SSOResponseBody {
  url: string
}

export enum Urls {
  API = 'https://portal-api.cfx.re/v1/',
  SSO = 'auth/discourse?return=',
  REUPLOAD = 'assets/{id}/re-upload',
  BEGIN_UPLOAD = 'assets/{id}/versions/{version_id}/upload',
  FINALIZE_UPLOAD = 'assets/{id}/versions/{version_id}/upload/finalize',
  ASSET_DETAIL = 'assets/{id}',
  DELETE_VERSION = 'assets/{id}/versions/{version_id}'
}

// ---------------------------------------------------------------------------
// Official Cfx Portal API (https://portal-api.cfx.re/api, X-Api-Key auth).
// The shapes below follow the public reference; the ones above belong to the
// portal website's own session API, which the cookie login still uses.
// ---------------------------------------------------------------------------

export interface PortalVersion {
  id: number
  version: string
  created_at: string
  is_release_candidate: boolean
  /** created → submitted → active, or invalid when processing failed. */
  state: string
  original_file_name: string
  changelog?: string
  /** Category → messages, present only when processing found problems. */
  errors?: Record<string, string[]>
}

export interface PortalAsset {
  id: number
  name: string
  versions: PortalVersion[]
}

export interface PaginatedAssets {
  metadata: {
    current_page: number
    total_pages: number
    page_size: number
  }
  assets: PortalAsset[]
}

export interface UploadChunk {
  part_number: number
  byte_range_start: number
  byte_range_end: number // exclusive
  upload_url: string
}

export interface BeginChunkedUploadResponse {
  chunks: UploadChunk[]
}

export interface CreateVersionRequest {
  version: string
  original_file_name: string
  changelog?: string
  is_release_candidate: boolean
}

export interface PortalApiErrorBody {
  /** e.g. ASSET_VERSION_ALREADY_EXISTS, MAX_VERSIONS_REACHED */
  code?: string
  message?: string
  /** Only the 401 body uses this: { "error": "unauthorized" } */
  error?: string
  fields?: { field: string }[]
}
