import * as core from '@actions/core'
import puppeteer from 'puppeteer'
import type { Browser, Page } from 'puppeteer'
import axios from 'axios'

import { createReadStream, statSync } from 'fs'
import { basename } from 'path'
import {
  BeginUploadResponse,
  ReUploadResponse,
  SSOResponseBody,
  UploadedPart,
  UploadPart
} from './types.js'
import {
  deleteIfExists,
  resolveAssetId,
  getEnv,
  getUrl,
  preparePuppeteer,
  zipAsset,
  isBetaAsset,
  getFxManifestVersion,
  getChangelog,
  getAssetVersions,
  deleteAssetVersion
} from './utils.js'
import * as portal from './portal-api.js'
import { releaseLogFromInputs } from './release-log.js'

/**
 * Outputs the shared release workflow reads when it explains a failure on the
 * failure message: where the action got to (`stage`), what broke (`error`), and
 * what reached the portal (`version_id`). The numbers feed the messages too.
 *
 * `stage` is overwritten as the run moves on, so after a failure it names the
 * step that failed: prepare, login, create-version, upload, escrow, prune,
 * done.
 * @param name
 * @param value
 */
function report(name: string, value: string | number | boolean): void {
  // Diagnostics only: a missing GITHUB_OUTPUT file must never be what fails a
  // release.
  try {
    core.setOutput(name, String(value))
  } catch (error) {
    core.debug(
      `Could not set output ${name}: ${error instanceof Error ? error.message : String(error)}`
    )
  }
}

/** Seconds since `start` (a Date.now() value), rounded. */
function secondsSince(start: number): number {
  return Math.round((Date.now() - start) / 1000)
}

/**
 * The main function for the action.
 * @returns {Promise<void>} Resolves when the action is complete.
 */
export async function run(): Promise<void> {
  let browser: Browser | undefined

  try {
    // With an API key the whole release goes through the official Portal API:
    // a header on plain HTTPS requests. No Chrome, no forum session, no SSO
    // redirect — the step that timed out tstudio_cafe_marina v1.0.2 on
    // 2026-12-09 does not exist on this path. Without a key the cookie login
    // below still works exactly as before.
    const apiKey = core.getInput('apiKey').trim()
    report('upload_path', apiKey ? 'api' : 'cookie')
    report('stage', 'prepare')

    if (apiKey) {
      await runWithApiKey(apiKey)
      return
    }

    if (core.getInput('deleteInvalidVersions').toLowerCase() === 'true') {
      core.warning(
        'deleteInvalidVersions needs the Portal API key; the cookie path ' +
          'does not read version states, so no rejected version is deleted.'
      )
    }

    const executablePath = await preparePuppeteer()

    browser = await puppeteer.launch({
      headless: true,
      executablePath,
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    })

    const page = await browser.newPage()

    let assetId = core.getInput('assetId')
    let assetName = core.getInput('assetName')

    let zipPath = core.getInput('zipPath')
    const makeZip = core.getInput('makeZip').toLowerCase() === 'true'
    const skipUpload = core.getInput('skipUpload').toLowerCase() === 'true'
    const deleteOlderVersions =
      core.getInput('deleteOlderVersions').toLowerCase() === 'true'

    // chunkSize is no longer read: since 2026-12 the portal decides the part sizes.
    const maxRetries = parseInt(core.getInput('maxRetries'))

    if (isNaN(maxRetries)) {
      throw new Error('Invalid max retries. Must be a number.')
    }

    if (skipUpload) {
      await loginToPortal(browser, page, maxRetries)
      core.info('Skipping upload...')
      return
    }

    const betaInput = core.getInput('beta').toLowerCase()
    let beta = false

    if (betaInput === 'true') {
      beta = true
    } else if (betaInput === 'false') {
      beta = false
    } else {
      beta = await isBetaAsset(zipPath)
    }

    const changelog = await getChangelog(zipPath)

    // No asset id or name provided, using the repository name
    if (!assetId && !assetName) {
      core.debug('No asset id or name provided, using repository name...')
      assetName = basename(getEnv('GITHUB_WORKSPACE'))
    }

    const version = await getFxManifestVersion(zipPath)

    report('stage', 'login')
    await loginToPortal(browser, page, maxRetries)

    core.info('Redirected to CFX Portal. Uploading file ...')
    const cookies = await getCookies(browser)

    if (assetName) {
      assetId = await resolveAssetId(assetName, cookies)
    }

    zipPath = await getZipPath(assetName, zipPath, makeZip)

    const discord = releaseLogFromInputs({
      version,
      assetId,
      notes: changelog,
      path: 'cookie'
    })
    const zipBytes = statSync(zipPath).size
    report('zip_bytes', zipBytes)
    await discord?.uploading(zipBytes)

    report('stage', 'upload')
    const uploadStart = Date.now()
    const uploadedVersionId = await uploadZip(
      zipPath,
      assetId,
      cookies,
      beta,
      version,
      changelog,
      maxRetries
    )
    const uploadSeconds = secondsSince(uploadStart)
    report('version_id', uploadedVersionId)
    report('upload_seconds', uploadSeconds)
    await discord?.uploaded(uploadSeconds)

    const discordWebhook = core.getInput('discordWebhook')
    const escrowTimeout = parseInt(core.getInput('escrowTimeout'), 10) || 900

    // Escrow settles BEFORE anything is pruned. Pruning deletes the settled
    // versions that waitForLive uses as its out-of-escrow reference, so doing it
    // first makes the liveness check compare the new version against another
    // equally-unsettled one and report live immediately — see waitForLive.
    //
    // Waiting first is also what makes the prune cheap: the portal refuses to
    // drop the last settled version while the new one is still in escrow, which
    // is the whole reason deleteVersionWaitingForEscrow has to retry a 409. By
    // this point that guard is a safety net rather than the normal path.
    let live = false
    report('stage', 'escrow')
    const escrowStart = Date.now()
    if (deleteOlderVersions || discordWebhook) {
      live = await waitForLive(
        assetId,
        uploadedVersionId,
        cookies,
        escrowTimeout
      )
    }
    const escrowSeconds = secondsSince(escrowStart)
    report('live', live)
    report('escrow_seconds', escrowSeconds)

    // The last message comes before the prune: whether the version is live is
    // settled now, and a slow prune (it waits out the escrow guard) must not
    // hold the news back.
    await discord?.finish(live, escrowSeconds, escrowTimeout)

    report('stage', 'prune')
    if (deleteOlderVersions) {
      core.info('Deleting older versions ...')

      // Keep the just-uploaded version plus the newest (keepVersions - 1) other
      // versions as a rollback margin; prune everything older. Default 1 keeps
      // only the newest version (original behaviour).
      const keepVersions = Math.max(
        1,
        parseInt(core.getInput('keepVersions'), 10) || 1
      )

      const versions = await getAssetVersions(assetId, cookies)
      const prunable = versions
        .filter(v => v.id !== uploadedVersionId)
        .sort(
          (a, b) =>
            new Date(b.created_at).getTime() -
              new Date(a.created_at).getTime() || b.id - a.id
        )
        .slice(keepVersions - 1)

      for (const v of prunable) {
        await deleteVersionWaitingForEscrow(assetId, v.id, cookies)
      }
    }
    report('stage', 'done')
  } catch (error) {
    if (axios.isAxiosError(error)) {
      type ErrorData = {
        message?: string
        errors?: string
        // The official Portal API names its failures: { code, message, fields }.
        code?: string
      }

      const status = error.response?.status
      const data = error.response?.data as ErrorData | undefined
      const message = error.message

      core.error(`API Request failed [${status}]: ${message}`)
      if (data) {
        core.error(`Response body: ${JSON.stringify(data, null, 2)}`)
      }

      const detail = data?.message || data?.errors || message || 'Unknown error'
      const text = data?.code ? `${data.code}: ${detail}` : detail

      report('error', `[${status ?? 'no response'}] ${text}`)
      core.setFailed(text)
    } else if (error instanceof Error) {
      report('error', error.message)
      core.setFailed(error.message)
    }
  } finally {
    await browser?.close()
  }
}

/**
 * The release through the official Cfx Portal API, authenticated with an API
 * key: create the version, upload the archive in the chunks the portal hands
 * out, finalize, wait for escrow, prune, notify. Same inputs and same order as
 * the cookie path in run(); only the way of talking to the portal differs.
 * @param apiKey the account's Portal API key
 */
async function runWithApiKey(apiKey: string): Promise<void> {
  let assetId = core.getInput('assetId')
  let assetName = core.getInput('assetName')

  let zipPath = core.getInput('zipPath')
  const makeZip = core.getInput('makeZip').toLowerCase() === 'true'
  const skipUpload = core.getInput('skipUpload').toLowerCase() === 'true'
  const deleteOlderVersions =
    core.getInput('deleteOlderVersions').toLowerCase() === 'true'
  const deleteInvalidVersions =
    core.getInput('deleteInvalidVersions').toLowerCase() === 'true'

  const maxRetries = parseInt(core.getInput('maxRetries'))

  if (isNaN(maxRetries)) {
    throw new Error('Invalid max retries. Must be a number.')
  }

  if (skipUpload) {
    await portal.checkApiKey(apiKey, maxRetries)
    core.info('API key accepted. Skipping upload...')
    return
  }

  const betaInput = core.getInput('beta').toLowerCase()
  let beta = false

  if (betaInput === 'true') {
    beta = true
  } else if (betaInput === 'false') {
    beta = false
  } else {
    beta = await isBetaAsset(zipPath)
  }

  const changelog = await getChangelog(zipPath)

  // No asset id or name provided, using the repository name
  if (!assetId && !assetName) {
    core.debug('No asset id or name provided, using repository name...')
    assetName = basename(getEnv('GITHUB_WORKSPACE'))
  }

  const version = await getFxManifestVersion(zipPath)

  if (assetName) {
    assetId = await portal.findAssetIdByName(apiKey, assetName, maxRetries)
  }

  // Before the version is created: that request is the one the portal refuses
  // with MAX_VERSIONS_REACHED once rejected versions fill the asset.
  if (deleteInvalidVersions) {
    await deleteRejectedVersions(apiKey, assetId, maxRetries)
  }

  zipPath = await getZipPath(assetName, zipPath, makeZip)

  const discord = releaseLogFromInputs({
    version,
    assetId,
    notes: changelog,
    path: 'api'
  })
  const zipBytes = statSync(zipPath).size
  report('zip_bytes', zipBytes)
  await discord?.uploading(zipBytes)

  core.info('Uploading through the Cfx Portal API ...')
  const uploadStart = Date.now()
  const uploadedVersionId = await uploadZipWithApiKey(
    apiKey,
    zipPath,
    assetId,
    beta,
    version,
    changelog,
    maxRetries
  )
  const uploadSeconds = secondsSince(uploadStart)
  report('upload_seconds', uploadSeconds)
  await discord?.uploaded(uploadSeconds)

  const discordWebhook = core.getInput('discordWebhook')
  const escrowTimeout = parseInt(core.getInput('escrowTimeout'), 10) || 900

  // Escrow first, prune second — the order run() explains.
  let live = false
  report('stage', 'escrow')
  const escrowStart = Date.now()
  if (deleteOlderVersions || discordWebhook) {
    live = await waitForActive(
      apiKey,
      assetId,
      uploadedVersionId,
      version,
      escrowTimeout,
      maxRetries
    )
  }
  const escrowSeconds = secondsSince(escrowStart)
  report('live', live)
  report('escrow_seconds', escrowSeconds)

  // Before the prune, for the reason run() gives.
  await discord?.finish(live, escrowSeconds, escrowTimeout)

  report('stage', 'prune')
  if (deleteOlderVersions) {
    core.info('Deleting older versions ...')

    const keepVersions = Math.max(
      1,
      parseInt(core.getInput('keepVersions'), 10) || 1
    )

    const versions = await portal.listVersions(apiKey, assetId, maxRetries)
    const prunable = versions
      .filter(v => v.id !== uploadedVersionId)
      .sort(
        (a, b) =>
          new Date(b.created_at).getTime() - new Date(a.created_at).getTime() ||
          b.id - a.id
      )
      .slice(keepVersions - 1)

    for (const v of prunable) {
      await deleteVersionWaitingForEscrow(assetId, v.id, '', async () =>
        portal.deleteVersion(apiKey, assetId, v.id, maxRetries)
      )
    }
  }
  report('stage', 'done')
}

/**
 * Deletes every version the portal rejected (state `invalid`).
 *
 * A rejected version can never be downloaded, yet it still takes one of the
 * asset's version slots. The prune after an upload would clear it, but that
 * prune only runs after an upload clears escrow, so an asset whose uploads keep
 * being rejected fills up and the next create answers MAX_VERSIONS_REACHED
 * (tstudio_cayo_tunnel, 2026-12-18: 1.1.17 and 1.1.18 rejected, 1.1.19 refused).
 * Deleting a rejected version does not free its version string; the portal
 * keeps that reserved.
 *
 * Nothing here fails the release. A version that cannot be listed or deleted
 * is logged as a warning and the upload goes ahead: if a slot is free it
 * succeeds, and if not, the create request says so in the portal's own words.
 * @param apiKey the account's Portal API key
 * @param assetId asset id
 * @param maxRetries attempts per portal request
 */
async function deleteRejectedVersions(
  apiKey: string,
  assetId: string,
  maxRetries: number
): Promise<void> {
  let rejected: { id: number; version: string }[]
  try {
    const versions = await portal.listVersions(apiKey, assetId, maxRetries)
    rejected = versions.filter(v => v.state === 'invalid')
  } catch (error) {
    core.warning(
      `Could not list the versions to delete rejected ones: ${error instanceof Error ? error.message : String(error)}`
    )
    return
  }

  if (rejected.length === 0) {
    core.info('No rejected versions on the portal.')
    return
  }

  for (const v of rejected) {
    core.info(`Deleting rejected version ${v.version} (id ${v.id}) ...`)
    try {
      await portal.deleteVersion(apiKey, assetId, v.id, maxRetries)
    } catch (error) {
      core.warning(
        `Could not delete rejected version ${v.version} (id ${v.id}): ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }
}

/**
 * Uploads the archive through the official Portal API and returns the id of
 * the version it now belongs to.
 *
 * The chunks go straight to storage, each to its own pre-signed URL, one after
 * another (a part takes about a third of a second from a runner; a 1 GiB
 * archive is 128 of them). Those URLs are short-lived. Storage answers an
 * expired one with 403, and the reference's remedy is to begin the upload
 * again for a fresh set — so that is what happens, twice at most, before the
 * failure is passed on.
 * @param apiKey the account's Portal API key
 * @param zipPath
 * @param assetId
 * @param beta whether to publish as a release candidate
 * @param version version string from fxmanifest.lua
 * @param changelog
 * @param maxRetries attempts per chunk and per portal request
 * @returns {Promise<number>} the uploaded version id
 */
async function uploadZipWithApiKey(
  apiKey: string,
  zipPath: string,
  assetId: string,
  beta: boolean,
  version: string,
  changelog: string,
  maxRetries: number
): Promise<number> {
  report('stage', 'create-version')
  const versionId = await portal.createOrResumeVersion(
    apiKey,
    assetId,
    {
      version,
      original_file_name: basename(zipPath),
      changelog: changelog.slice(0, portal.MAX_CHANGELOG_LENGTH),
      is_release_candidate: beta
    },
    maxRetries
  )
  // From here a version exists on the portal: a failure now leaves it open in
  // state `created`, which a re-run resumes. The failure card says so.
  report('version_id', versionId)
  report('stage', 'upload')

  const size = statSync(zipPath).size
  core.debug(`Total size: ${size}`)

  const maxRounds = 3

  for (let round = 1; ; round++) {
    const chunks = await portal.beginUpload(
      apiKey,
      assetId,
      versionId,
      size,
      maxRetries
    )

    try {
      const uploadedParts: UploadedPart[] = []

      for (const chunk of chunks) {
        uploadedParts.push(
          await putPartWithRetry(
            zipPath,
            {
              part_number: chunk.part_number,
              url: chunk.upload_url,
              byte_range_start: chunk.byte_range_start,
              byte_range_end: chunk.byte_range_end
            },
            maxRetries
          )
        )

        core.info(`Uploaded part ${uploadedParts.length}/${chunks.length}`)
      }

      await portal.finalizeUpload(
        apiKey,
        assetId,
        versionId,
        uploadedParts,
        maxRetries
      )

      core.info('Upload completed.')
      return versionId
    } catch (error) {
      const expiredUrl =
        axios.isAxiosError(error) &&
        error.response?.status === 403 &&
        !String(error.config?.url ?? '').startsWith(portal.PORTAL_API)

      if (!expiredUrl || round >= maxRounds) throw error

      core.warning(
        `Storage refused a chunk with 403, which is how an expired upload URL ` +
          `answers. Beginning the upload again for fresh URLs — round ` +
          `${round + 1}/${maxRounds}.`
      )
    }
  }
}

/**
 * Waits for the uploaded version to become `active`, by asking the portal for
 * that version's own state.
 *
 * The cookie path has to infer "live" by comparing the new version with an
 * older one (see waitForLive), which goes wrong whenever that older version is
 * itself unfinished. The official API has a status endpoint, so there is
 * nothing to infer: `active` is live, `invalid` is rejected.
 *
 * A rejected version fails the release, with the portal's reasons: customers
 * cannot download it, and saying anything else would be a false go-live. A poll
 * that merely fails to get through is different — the upload has succeeded by
 * then, so it is logged and tried again until the time is up.
 * @param apiKey the account's Portal API key
 * @param assetId
 * @param versionId the uploaded version
 * @param version version string, for the messages
 * @param timeoutSeconds max seconds to wait
 * @param maxRetries attempts per portal request
 * @param onTick called after every poll that is not the last, with the seconds
 *   waited so far (the release card throttles its own refreshes)
 * @returns Whether the version was confirmed active within the timeout.
 * @throws If the portal marks the version invalid.
 */
async function waitForActive(
  apiKey: string,
  assetId: string,
  versionId: number,
  version: string,
  timeoutSeconds: number,
  maxRetries: number,
  onTick?: (waitedSeconds: number) => Promise<void>
): Promise<boolean> {
  // The reference asks for 10 to 30 seconds between status requests.
  const delayMs = 15000
  const start = Date.now()
  const deadline = start + Math.max(0, timeoutSeconds) * 1000

  core.info('Waiting for the new version to clear escrow ...')
  for (;;) {
    let state: string | undefined

    try {
      state = await portal.getVersionStatus(
        apiKey,
        assetId,
        versionId,
        maxRetries
      )
      core.info(`Escrow poll: uploaded state="${state}"`)
    } catch (error) {
      core.warning(
        `Escrow poll failed, will ask again: ${error instanceof Error ? error.message : String(error)}`
      )
    }

    if (state === 'active') return true

    if (state === 'invalid') {
      let reasons = 'the portal gave no reason'

      try {
        const details = await portal.getVersion(
          apiKey,
          assetId,
          versionId,
          maxRetries
        )
        if (details.errors) reasons = JSON.stringify(details.errors)
      } catch {
        // The verdict stands without the reasons.
      }

      throw new Error(
        `The portal rejected version ${version} while processing it ` +
          `(state "invalid"): ${reasons}`
      )
    }

    if (Date.now() >= deadline) return false
    await onTick?.(secondsSince(start))
    await new Promise(resolve => setTimeout(resolve, delayMs))
  }
}

/**
 * Deletes an asset version, tolerating the portal's escrow race.
 *
 * Immediately after upload the new version is still processing in escrow and does
 * not yet count towards the portal's "an asset must keep at least one version"
 * rule. Deleting the previous last version therefore fails with
 * 409 "cannot delete last version". That state is transient: once escrow
 * releases, the new version counts and the delete succeeds. We retry only that
 * specific 409 (waiting for escrow to finish); every other error is surfaced
 * immediately so genuine failures still fail the build.
 * @param assetId
 * @param versionId
 * @param cookies
 */
async function deleteVersionWaitingForEscrow(
  assetId: string,
  versionId: number,
  cookies: string,
  // The API-key path deletes through the official API instead; the waiting
  // around it is the same.
  remove: () => Promise<void> = async () =>
    deleteAssetVersion(assetId, versionId, cookies)
): Promise<void> {
  const maxAttempts = 40
  const delayMs = 15000

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await remove()
      return
    } catch (error) {
      const body = axios.isAxiosError(error)
        ? `${JSON.stringify(error.response?.data ?? '')} ${error.message}`
        : ''
      // The same guard under two names: the website's session API answers 409
      // "cannot delete last version", the official API 400
      // LAST_ACTIVE_ASSET_VERSION.
      const isEscrowGuard =
        axios.isAxiosError(error) &&
        ((error.response?.status === 409 && /last version/i.test(body)) ||
          portal.portalErrorCode(error) === 'LAST_ACTIVE_ASSET_VERSION')

      if (!isEscrowGuard || attempt === maxAttempts) {
        throw error
      }

      core.info(
        `New version still in escrow; portal will not drop the last old version yet. ` +
          `Waiting ${delayMs / 1000}s before retrying delete of version ${versionId} ` +
          `(attempt ${attempt}/${maxAttempts})...`
      )
      await new Promise(resolve => setTimeout(resolve, delayMs))
    }
  }
}

/**
 * Waits for the just-uploaded version to clear escrow (go live).
 *
 * "Live" is detected without hard-coding portal state strings: a version that
 * was already on the asset before this upload is, by definition, out of escrow,
 * so the new version is live once its `state` matches that reference version's.
 *
 * **This must run before any pruning.** `deleteOlderVersions` removes precisely
 * the settled versions the comparison depends on. Prune first and the newest
 * remaining "reference" is another freshly-created version, as unsettled as the
 * one being measured — the states match on the very first poll and the caller
 * is told the upload is live seconds after the last chunk. Measured on
 * tstudio_cveh_police_1: v1.0.19 (no pruning) polled 17 times across ~4 minutes
 * and waited for `active`; v1.0.21 (pruning first) polled once and reported
 * live immediately. Nothing about the upload was wrong — only the report.
 * @param assetId
 * @param uploadedVersionId
 * @param cookies
 * @param timeoutSeconds max seconds to wait for escrow to clear
 * @param onTick called after every poll that is not the last, with the seconds
 *   waited so far
 * @returns Whether escrow was confirmed cleared within the timeout.
 */
async function waitForLive(
  assetId: string,
  uploadedVersionId: number,
  cookies: string,
  timeoutSeconds: number,
  onTick?: (waitedSeconds: number) => Promise<void>
): Promise<boolean> {
  try {
    const delayMs = 15000
    const start = Date.now()
    const deadline = start + Math.max(0, timeoutSeconds) * 1000

    core.info('Waiting for the new version to clear escrow ...')
    for (;;) {
      const versions = await getAssetVersions(assetId, cookies)
      const mine = versions.find(v => v.id === uploadedVersionId)
      const reference = versions
        .filter(v => v.id !== uploadedVersionId)
        .sort(
          (a, b) =>
            new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
        )[0]

      core.info(
        `Escrow poll: uploaded state="${mine?.state ?? 'n/a'}", ` +
          `reference live state="${reference?.state ?? 'n/a'}"`
      )

      if (mine && reference && mine.state === reference.state) return true
      if (Date.now() >= deadline) return false
      await onTick?.(secondsSince(start))
      await new Promise(resolve => setTimeout(resolve, delayMs))
    }
  } catch (error) {
    // The upload has already succeeded by here, so a polling failure must not
    // fail the release — it only costs us the certainty of the Discord label.
    core.warning(
      `Escrow wait skipped (non-fatal): ${error instanceof Error ? error.message : String(error)}`
    )
    return false
  }
}

/**
 * Logs in to the CFX Portal and waits for the page to load.
 * If the login fails, it will retry up to `maxRetries` times.
 * @param browser
 * @param page
 * @param maxRetries
 * @throws If the login fails after `maxRetries` attempts.
 */
async function loginToPortal(
  browser: Browser,
  page: Page,
  maxRetries: number
): Promise<void> {
  const redirectUrl = await getRedirectUrl(page, maxRetries)
  await setForumCookie(browser, page)

  await page.goto(redirectUrl, {
    waitUntil: 'networkidle0'
  })

  if (page.url().includes('portal.cfx.re')) {
    core.info('Redirected to CFX Portal.')
    return
  }

  throw new Error('Redirect failed. Make sure the provided Cookie is valid.')
}

/**
 * Navigates to the SSO URL and waits for the page to load.
 * If the navigation fails, it will retry up to `maxRetries` times.
 * @param page
 * @param maxRetries
 * @returns {Promise<string>} The redirect URL.
 * @throws If the navigation fails after `maxRetries` attempts.
 */
async function getRedirectUrl(page: Page, maxRetries: number): Promise<string> {
  let loaded = false
  let attempt = 0
  let redirectUrl = null

  while (!loaded && attempt < maxRetries) {
    try {
      core.info('Navigating to SSO URL ...')

      await page.goto(getUrl('SSO'), {
        waitUntil: 'networkidle0'
      })

      core.info('Navigated to SSO URL. Parsing response body ...')

      const responseBody = await page.evaluate(
        () => JSON.parse(document.body.innerText) as SSOResponseBody
      )

      core.debug('Parsed response body.')

      redirectUrl = responseBody.url

      core.info('Redirected to Forum Origin ...')

      const forumUrl = new URL(redirectUrl).origin
      await page.goto(forumUrl)

      loaded = true
    } catch {
      core.info(`Failed to navigate to SSO URL. Retrying in 1 seconds...`)
      await new Promise(resolve => setTimeout(resolve, 1000))
      attempt++
    }
  }

  if (!loaded || redirectUrl == null) {
    throw new Error(
      `Failed to navigate to SSO URL after ${maxRetries} attempts.`
    )
  }

  return redirectUrl
}

/**
 * Sets the cookie for the cfx.re login.
 * @param browser
 * @param page
 * @returns {Promise<void>} Resolves when the cookie has been set.
 */
async function setForumCookie(browser: Browser, page: Page): Promise<void> {
  core.info('Setting cookies ...')

  await browser.setCookie({
    name: '_t',
    value: core.getInput('cookie'),
    domain: 'forum.cfx.re',
    path: '/',
    expires: -1,
    httpOnly: true,
    secure: true
  })

  await page.evaluate(() => document.write('Cookie' + document.cookie))

  core.info('Cookies set. Following redirect...')
}

/**
 * Gets the cookies from the browser.
 * @param browser
 * @returns {Promise<string>} Resolves with the cookies as a string.
 */
async function getCookies(browser: Browser): Promise<string> {
  return await browser
    .cookies()
    .then(cookies =>
      cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ')
    )
}

/**
 * Retrieves the zipPath or creates a zip based on the provided parameters.
 * @param assetName - The name of the asset.
 * @param zipPath - The path to the zip file.
 * @param makeZip - Flag indicating whether to create a zip file.
 * @returns {Promise<string>} Resolves with the path to the zip file.
 * @throws If neither zipPath nor makeZip is provided, or if the pre-zip command fails.
 */
async function getZipPath(
  assetName: string,
  zipPath: string,
  makeZip: boolean
): Promise<string> {
  core.debug('Zip path: ' + JSON.stringify(zipPath))
  if (zipPath.length > 0) {
    core.debug('Using provided zip path.')
    return zipPath
  }

  if (!makeZip && zipPath.length == 0) {
    throw new Error(
      'Either zipPath or makeZip must be provided to upload a file.'
    )
  }

  core.info('Creating zip file ...')

  // Clean up github things before zipping
  deleteIfExists('.git/')
  deleteIfExists('.github/')
  deleteIfExists('.vscode/')

  return zipAsset(assetName)
}

/**
 * Starts the re-upload process by creating a new version of the asset.
 *
 * Since 2026-12 the portal no longer takes chunk fields here: it creates the
 * version, and the file itself goes up in parts afterwards (see uploadZip).
 * @param zipPath
 * @param assetId
 * @param cookies
 * @param beta
 * @param version
 * @param changelog
 * @returns {Promise<[number, number]>} Resolves with the asset ID and the new version ID.
 * @throws If the re-upload fails due to errors in the response.
 */
async function startReupload(
  zipPath: string,
  assetId: string,
  cookies: string,
  beta: boolean,
  version: string,
  changelog: string
): Promise<[number, number]> {
  const originalFileName = basename(zipPath)

  core.info('Starting upload ...')

  core.debug(`Original file name: ${originalFileName}`)
  core.debug(`Beta: ${beta}`)
  core.debug(`Version: ${version}`)
  core.debug(`Changelog: ${changelog}`)

  const reUploadResponse = await axios.post<ReUploadResponse>(
    getUrl('REUPLOAD', { id: assetId }),
    {
      name: originalFileName,
      original_file_name: originalFileName,
      release_candidate: beta,
      version: version,
      changelog: changelog
    },
    {
      headers: {
        Cookie: cookies
      }
    }
  )

  if (reUploadResponse.data.errors) {
    core.debug(JSON.stringify(reUploadResponse.data.errors))
    throw new Error(
      'Failed to re-upload file. See debug logs for more information.'
    )
  }

  return [reUploadResponse.data.asset_id, reUploadResponse.data.version_id]
}

/**
 * Uploads a zip file to the specified asset with the portal's multipart flow
 * (the same one portal.cfx.re uses in the browser): the portal decides how the
 * file is split and hands back a presigned storage URL per part; every part is
 * PUT there, and the collected ETags finalize the upload.
 * @param zipPath
 * @param assetId
 * @param cookies
 * @param beta
 * @param version
 * @param changelog
 * @param maxRetries Attempts per part before the upload is abandoned.
 * @returns {Promise<number>} Resolves with the uploaded version ID when the upload is complete.
 * @throws If the upload fails at any stage.
 */
async function uploadZip(
  zipPath: string,
  assetId: string,
  cookies: string,
  beta: boolean,
  version: string,
  changelog: string,
  maxRetries: number
): Promise<number> {
  const [assetIdReupload, versionId] = await startReupload(
    zipPath,
    assetId,
    cookies,
    beta,
    version,
    changelog
  )

  const size = statSync(zipPath).size
  core.debug(`Total size: ${size}`)

  const beginResponse = await axios.post<BeginUploadResponse>(
    getUrl('BEGIN_UPLOAD', { id: assetIdReupload, version_id: versionId }),
    { size },
    {
      headers: {
        Cookie: cookies
      }
    }
  )

  const { parts } = beginResponse.data

  if (!Array.isArray(parts)) {
    throw new Error('The portal returned no upload parts for this version.')
  }
  const uploadedParts: UploadedPart[] = []

  // One after another, like the portal frontend does.
  for (const part of parts) {
    uploadedParts.push(await putPartWithRetry(zipPath, part, maxRetries))

    core.info(`Uploaded part ${uploadedParts.length}/${parts.length}`)
  }

  await finalizeUpload(assetIdReupload, versionId, uploadedParts, cookies)

  return versionId
}

/**
 * PUTs one part of the zip to its presigned URL, retrying transient failures.
 *
 * The URL points at the storage backend, not the portal, so the portal cookies
 * are not sent, and the part goes up without a Content-Type (the frontend PUTs a
 * bare Blob slice). byte_range_end is exclusive: the frontend cuts each part with
 * File.slice(byte_range_start, byte_range_end).
 *
 * Retrying is safe: a PUT to the same presigned URL replaces that part. Only
 * transient failures are retried (5xx, 429, network); any other 4xx means the
 * request itself is wrong, e.g. an expired URL, and repeating it changes nothing.
 * A tstudio_gasstations upload on 2026-12-02 saw a single 503 on a part.
 * @param zipPath
 * @param part
 * @param maxRetries Attempts to make before giving up.
 * @returns {Promise<UploadedPart>} Resolves with the part number and its ETag.
 * @throws The last error seen, once the attempts are exhausted.
 */
async function putPartWithRetry(
  zipPath: string,
  part: UploadPart,
  maxRetries: number
): Promise<UploadedPart> {
  const { part_number, url, byte_range_start, byte_range_end } = part
  let lastError: unknown

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      // A fresh stream per attempt: a consumed stream cannot be replayed.
      const response = await axios.put(
        url,
        createReadStream(zipPath, {
          start: byte_range_start,
          end: byte_range_end - 1 // createReadStream's end is inclusive
        }),
        {
          headers: {
            'Content-Length': byte_range_end - byte_range_start,
            'Content-Type': false
          },
          maxBodyLength: Infinity,
          maxRedirects: 0, // following a redirect would buffer the whole part
          // Without a timeout a half-open connection can hang for the job's
          // whole remaining wall clock, printing nothing.
          timeout: 600000
        }
      )

      const etag = response.headers.etag as string | undefined

      if (!etag) {
        throw new Error(`Part ${part_number}: the storage returned no ETag.`)
      }

      return { part_number, etag }
    } catch (error) {
      const status = axios.isAxiosError(error)
        ? error.response?.status
        : undefined

      if (status !== undefined && status < 500 && status !== 429) {
        throw error
      }

      lastError = error

      if (attempt === maxRetries) {
        break
      }

      // Exponential, capped at 30s, so the retries outlast a short outage.
      const delayMs = Math.min(2000 * 2 ** (attempt - 1), 30000)
      const reason =
        status ?? (error instanceof Error ? error.message : 'network error')

      core.warning(
        `Part ${part_number} failed (${reason}). Retrying in ${delayMs / 1000}s ` +
          `— attempt ${attempt + 1}/${maxRetries}.`
      )

      await new Promise(resolve => setTimeout(resolve, delayMs))
    }
  }

  throw lastError
}

/**
 * Finalizes the upload with the ETag of every part.
 * @param assetId
 * @param versionId
 * @param uploadedParts
 * @param cookies
 * @returns {Promise<void>} Resolves when the upload is complete.
 */
async function finalizeUpload(
  assetId: number,
  versionId: number,
  uploadedParts: UploadedPart[],
  cookies: string
): Promise<void> {
  await axios.post(
    getUrl('FINALIZE_UPLOAD', { id: assetId, version_id: versionId }),
    { uploaded_parts: uploadedParts },
    {
      headers: {
        Cookie: cookies
      }
    }
  )

  core.info('Upload completed.')
}
