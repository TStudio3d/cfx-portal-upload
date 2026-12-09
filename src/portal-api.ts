import * as core from '@actions/core'
import axios from 'axios'

import {
  BeginChunkedUploadResponse,
  CreateVersionRequest,
  PaginatedAssets,
  PortalApiErrorBody,
  PortalVersion,
  UploadChunk,
  UploadedPart
} from './types.js'

/**
 * Client for the official Cfx Portal API.
 *
 * Every request carries the account's API key in `X-Api-Key`; there is no
 * browser, no forum session and no SSO redirect to wait for. The key is created
 * on portal.cfx.re → Assets → API Keys, one per account.
 */
export const PORTAL_API = 'https://portal-api.cfx.re/api/v1'

/** Longest changelog the portal accepts. */
export const MAX_CHANGELOG_LENGTH = 10_000

const sleep = async (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms))

/**
 * The portal's error code for a failed request, e.g.
 * `ASSET_VERSION_ALREADY_EXISTS`, or undefined when the failure carries none.
 * @param error anything caught from a portal call
 * @returns the `code` field of the error body, if there is one
 */
export function portalErrorCode(error: unknown): string | undefined {
  if (!axios.isAxiosError(error)) return undefined
  const data = error.response?.data as PortalApiErrorBody | undefined
  return typeof data?.code === 'string' ? data.code : undefined
}

interface CallOptions {
  body?: unknown
  /**
   * Whether the request may be sent again after a 5xx or a dropped connection.
   * False for requests that create or consume something: the first attempt may
   * have gone through even though its answer never arrived.
   */
  repeatable: boolean
  attempts: number
}

/**
 * Sends one request to the Portal API.
 *
 * A 429 is always retried, because the portal turned the request away before
 * doing anything, and the waits grow (15s, 30s, 60s, capped at 120s) as the
 * reference asks. A 5xx or a network failure is retried only for repeatable
 * requests. A 401 is reported in plain words instead of as a bare status: it is
 * the one failure whose fix is outside the repository.
 * @param apiKey the account's Portal API key
 * @param method HTTP method
 * @param path path below /api/v1, without a leading slash
 * @param options body, retry policy and attempt budget
 * @returns the parsed response body
 */
async function call<T>(
  apiKey: string,
  method: 'get' | 'post' | 'delete',
  path: string,
  { body, repeatable, attempts }: CallOptions
): Promise<T> {
  const url = `${PORTAL_API}/${path}`
  const config = { headers: { 'X-Api-Key': apiKey }, timeout: 60_000 }

  for (let attempt = 1; ; attempt++) {
    try {
      const response =
        method === 'post'
          ? await axios.post<T>(url, body ?? {}, config)
          : method === 'delete'
            ? await axios.delete<T>(url, config)
            : await axios.get<T>(url, config)

      return response.data
    } catch (error) {
      const failed = axios.isAxiosError(error)
      const status = failed ? error.response?.status : undefined

      if (status === 401) {
        throw new Error(
          'The Cfx Portal rejected the API key (HTTP 401). Generating a new key ' +
            'on portal.cfx.re → Assets → API Keys replaces the old one, so the ' +
            'secret that holds it has to be updated as well.'
        )
      }

      const transient =
        failed &&
        (status === 429 ||
          (repeatable && (status === undefined || status >= 500)))

      if (!transient || attempt >= attempts) throw error

      const delayMs =
        status === 429
          ? Math.min(15_000 * 2 ** (attempt - 1), 120_000)
          : Math.min(2000 * 2 ** (attempt - 1), 30_000)

      core.warning(
        `Portal API ${method.toUpperCase()} ${path} failed ` +
          `(${status ?? 'network error'}). Retrying in ${delayMs / 1000}s ` +
          `— attempt ${attempt + 1}/${attempts}.`
      )

      await sleep(delayMs)
    }
  }
}

/**
 * Confirms the key is accepted, without touching any asset.
 * @param apiKey the account's Portal API key
 * @param attempts attempt budget
 */
export async function checkApiKey(
  apiKey: string,
  attempts: number
): Promise<void> {
  await call<PaginatedAssets>(apiKey, 'get', 'assets?page=1&size=1', {
    repeatable: true,
    attempts
  })
}

/**
 * Finds the id of the account's asset with exactly this name.
 * @param apiKey the account's Portal API key
 * @param name asset name as shown on the portal
 * @param attempts attempt budget per page
 * @returns the asset id, as the string the rest of the action passes around
 */
export async function findAssetIdByName(
  apiKey: string,
  name: string,
  attempts: number
): Promise<string> {
  core.debug(`Searching asset id for ${name}...`)

  for (let page = 1; ; page++) {
    const result = await call<PaginatedAssets>(
      apiKey,
      'get',
      `assets?page=${page}&size=100`,
      { repeatable: true, attempts }
    )

    const match = (result.assets ?? []).find(asset => asset.name === name)
    if (match) {
      core.debug('Found asset id: ' + match.id)
      return match.id.toString()
    }

    if (page >= (result.metadata?.total_pages ?? 1)) break
  }

  throw new Error(
    `No asset named "${name}" belongs to the account of this API key.`
  )
}

/**
 * Lists every version of an asset.
 * @param apiKey the account's Portal API key
 * @param assetId asset id
 * @param attempts attempt budget
 * @returns all versions, in the portal's order
 */
export async function listVersions(
  apiKey: string,
  assetId: string,
  attempts: number
): Promise<PortalVersion[]> {
  core.debug(`Fetching versions for asset ${assetId}...`)

  return await call<PortalVersion[]>(
    apiKey,
    'get',
    `assets/${assetId}/versions`,
    { repeatable: true, attempts }
  )
}

/**
 * Reads one version, including the `errors` of a rejected one.
 * @param apiKey the account's Portal API key
 * @param assetId asset id
 * @param versionId version id
 * @param attempts attempt budget
 * @returns the version
 */
export async function getVersion(
  apiKey: string,
  assetId: string,
  versionId: number,
  attempts: number
): Promise<PortalVersion> {
  return await call<PortalVersion>(
    apiKey,
    'get',
    `assets/${assetId}/versions/${versionId}`,
    { repeatable: true, attempts }
  )
}

/**
 * Reads just the state of a version; the cheap call meant for polling.
 * @param apiKey the account's Portal API key
 * @param assetId asset id
 * @param versionId version id
 * @param attempts attempt budget
 * @returns created, submitted, active or invalid
 */
export async function getVersionStatus(
  apiKey: string,
  assetId: string,
  versionId: number,
  attempts: number
): Promise<string> {
  const { status } = await call<{ status: string }>(
    apiKey,
    'get',
    `assets/${assetId}/versions/${versionId}/status`,
    { repeatable: true, attempts }
  )

  return status
}

/**
 * Deletes a version. Not repeated after a lost answer: a delete that did go
 * through would answer 404 the second time and read as a failure.
 * @param apiKey the account's Portal API key
 * @param assetId asset id
 * @param versionId version id
 * @param attempts attempt budget (rate limiting only)
 */
export async function deleteVersion(
  apiKey: string,
  assetId: string,
  versionId: number,
  attempts: number
): Promise<void> {
  core.info(`Deleting version ${versionId} of asset ${assetId}...`)

  await call<unknown>(
    apiKey,
    'delete',
    `assets/${assetId}/versions/${versionId}`,
    { repeatable: false, attempts }
  )
}

/**
 * Creates the version the archive will be uploaded to — or picks up the one an
 * earlier, interrupted run left behind.
 *
 * A version in state `created` exists without an archive. That is exactly what
 * a run leaves when it dies between creating the version and finalizing the
 * upload, and the portal will not create the same version string twice. Such a
 * version is safe to continue with: nothing was ever uploaded to it. This is
 * what makes re-running a failed release work instead of burning the number.
 *
 * Any other state means an archive is already there. Continuing would report a
 * release as published although this run uploaded nothing, so that stops here.
 * @param apiKey the account's Portal API key
 * @param assetId asset id
 * @param request version string, file name, changelog and release-candidate flag
 * @param attempts attempt budget
 * @returns the id of the version to upload to
 */
export async function createOrResumeVersion(
  apiKey: string,
  assetId: string,
  request: CreateVersionRequest,
  attempts: number
): Promise<number> {
  try {
    const created = await call<PortalVersion>(
      apiKey,
      'post',
      `assets/${assetId}/versions`,
      { body: request, repeatable: false, attempts }
    )

    return created.id
  } catch (error) {
    if (portalErrorCode(error) !== 'ASSET_VERSION_ALREADY_EXISTS') throw error

    const versions = await listVersions(apiKey, assetId, attempts)
    const existing = versions.find(v => v.version === request.version)

    if (!existing) throw error

    if (existing.state !== 'created') {
      throw new Error(
        `Version ${request.version} is already on the portal (state ` +
          `"${existing.state}"), so nothing was uploaded. If an earlier run ` +
          `of this release failed after its upload, that upload is the one ` +
          `the portal has; otherwise publish under a new version number.`
      )
    }

    core.info(
      `Version ${request.version} already exists on the portal without an ` +
        `archive (state "created"): an earlier run stopped before its upload ` +
        `finished. Continuing with that version (${existing.id}).`
    )

    return existing.id
  }
}

/**
 * Asks the portal how to split the archive and where to send each chunk.
 * Repeatable: beginning again simply hands out fresh URLs.
 * @param apiKey the account's Portal API key
 * @param assetId asset id
 * @param versionId version id, in state `created`
 * @param fileSize archive size in bytes
 * @param attempts attempt budget
 * @returns the chunks to upload, in order
 */
export async function beginUpload(
  apiKey: string,
  assetId: string,
  versionId: number,
  fileSize: number,
  attempts: number
): Promise<UploadChunk[]> {
  const { chunks } = await call<BeginChunkedUploadResponse>(
    apiKey,
    'post',
    `assets/${assetId}/versions/${versionId}/upload`,
    { body: { file_size: fileSize }, repeatable: true, attempts }
  )

  if (!Array.isArray(chunks) || chunks.length === 0) {
    throw new Error('The portal returned no upload chunks for this version.')
  }

  return chunks
}

/**
 * Hands the portal the ETag of every uploaded chunk; processing and escrow
 * start from here.
 * @param apiKey the account's Portal API key
 * @param assetId asset id
 * @param versionId version id
 * @param parts part number and ETag of every chunk, ETags as received
 * @param attempts attempt budget (rate limiting only)
 */
export async function finalizeUpload(
  apiKey: string,
  assetId: string,
  versionId: number,
  parts: UploadedPart[],
  attempts: number
): Promise<void> {
  await call<unknown>(
    apiKey,
    'post',
    `assets/${assetId}/versions/${versionId}/upload/finalize`,
    { body: { parts }, repeatable: false, attempts }
  )
}
