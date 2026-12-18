/* eslint-disable @typescript-eslint/unbound-method */
import { jest, describe, it, expect, beforeEach } from '@jest/globals'
import {
  registerAxiosMock,
  registerCoreMock,
  resetPackageMocks
} from './helpers/mocks.js'

// The API-key path: the release through the official Cfx Portal API
// (https://portal-api.cfx.re/api/v1, X-Api-Key). The portal client itself is
// the real module here; only axios underneath it is mocked, so these tests pin
// down the exact requests the portal receives.

const utilsMock = {
  deleteIfExists: jest.fn(),
  resolveAssetId: jest.fn(),
  getEnv: jest.fn(),
  getUrl: jest.fn(),
  preparePuppeteer: jest.fn(),
  zipAsset: jest.fn(),
  isBetaAsset: jest.fn(),
  getFxManifestVersion: jest.fn(),
  getChangelog: jest.fn(),
  getAssetVersions: jest.fn(),
  deleteAssetVersion: jest.fn()
}

const fsMock = {
  statSync: jest.fn(),
  createReadStream: jest.fn()
}

registerCoreMock()
registerAxiosMock()
jest.unstable_mockModule('../src/utils.js', () => utilsMock)
jest.unstable_mockModule('fs', () => {
  const actualFs = jest.requireActual<typeof import('fs')>('fs')
  return {
    ...actualFs,
    statSync: fsMock.statSync,
    createReadStream: fsMock.createReadStream
  }
})

const core = await import('@actions/core')
const main = await import('../src/main.js')
const puppeteer = (await import('puppeteer')).default
const utils = await import('../src/utils.js')
const axios = (await import('axios')).default
const fs = await import('fs')

const API = 'https://portal-api.cfx.re/api/v1'
const withKey = expect.objectContaining({
  headers: { 'X-Api-Key': 'key-123' }
})

const oneChunk = {
  part_number: 1,
  byte_range_start: 0,
  byte_range_end: 1024,
  upload_url: 'https://storage/part-1'
}

function portalError(
  status: number,
  data: unknown,
  url = `${API}/assets/123/versions`
): unknown {
  return {
    response: { status, data },
    config: { url },
    message: `Request failed with status code ${status}`
  }
}

function mockInputs(overrides: Record<string, string> = {}): void {
  const inputs: Record<string, string> = {
    apiKey: 'key-123',
    assetId: '123',
    zipPath: 'test.zip',
    maxRetries: '3',
    makeZip: 'false',
    beta: 'false',
    ...overrides
  }
  ;(core.getInput as jest.Mock).mockImplementation(
    (name: unknown) => inputs[name as string] ?? ''
  )
}

describe('main with an API key', () => {
  beforeEach(() => {
    resetPackageMocks()
    Object.values(utilsMock).forEach(mock => mock.mockReset())
    Object.values(fsMock).forEach(mock => mock.mockReset())
    ;(puppeteer.launch as jest.Mock).mockReset()
    ;(utils.getFxManifestVersion as jest.Mock).mockReturnValue('1.0.0')
    ;(utils.getChangelog as jest.Mock).mockReturnValue('test changelog')
    ;(axios.isAxiosError as unknown as jest.Mock).mockImplementation(
      (error: unknown) =>
        typeof error === 'object' && error !== null && 'response' in error
    )
    ;(fs.statSync as jest.Mock).mockReturnValue({ size: 1024 })
    ;(fs.createReadStream as jest.Mock).mockReturnValue({})
    mockInputs()
  })

  function mockCleanUpload(): void {
    ;(axios.post as jest.Mock)
      // create the version
      .mockResolvedValueOnce({ data: { id: 456, state: 'created' } })
      // begin the upload
      .mockResolvedValueOnce({ data: { chunks: [oneChunk] } })
      // finalize
      .mockResolvedValueOnce({ data: '' })
    ;(axios.put as jest.Mock).mockResolvedValueOnce({
      headers: { etag: '"etag-1"' }
    })
  }

  it('should publish through the Portal API without a browser', async () => {
    mockCleanUpload()

    await main.run()

    expect(core.setFailed).not.toHaveBeenCalled()
    // The point of the key: no Chrome, no forum login.
    expect(utils.preparePuppeteer).not.toHaveBeenCalled()
    expect(puppeteer.launch as jest.Mock).not.toHaveBeenCalled()

    expect(axios.post as jest.Mock).toHaveBeenNthCalledWith(
      1,
      `${API}/assets/123/versions`,
      {
        version: '1.0.0',
        original_file_name: 'test.zip',
        changelog: 'test changelog',
        is_release_candidate: false
      },
      withKey
    )
    expect(axios.post as jest.Mock).toHaveBeenNthCalledWith(
      2,
      `${API}/assets/123/versions/456/upload`,
      { file_size: 1024 },
      withKey
    )
    // byte_range_end is exclusive, createReadStream's end is inclusive.
    expect(fs.createReadStream as jest.Mock).toHaveBeenCalledWith('test.zip', {
      start: 0,
      end: 1023
    })
    // The chunk goes to storage: pre-signed, so the key must not travel there.
    expect(axios.put as jest.Mock).toHaveBeenCalledWith(
      'https://storage/part-1',
      expect.anything(),
      expect.objectContaining({
        headers: { 'Content-Length': 1024, 'Content-Type': false }
      })
    )
    // ETag exactly as received, quotes included.
    expect(axios.post as jest.Mock).toHaveBeenNthCalledWith(
      3,
      `${API}/assets/123/versions/456/upload/finalize`,
      { parts: [{ part_number: 1, etag: '"etag-1"' }] },
      withKey
    )
    expect(core.info).toHaveBeenCalledWith('Upload completed.')
  })

  it('should publish a release candidate when beta is true', async () => {
    mockInputs({ beta: 'true' })
    mockCleanUpload()

    await main.run()

    expect(axios.post as jest.Mock).toHaveBeenNthCalledWith(
      1,
      `${API}/assets/123/versions`,
      expect.objectContaining({ is_release_candidate: true }),
      withKey
    )
  })

  it('should cut a changelog down to what the portal accepts', async () => {
    ;(utils.getChangelog as jest.Mock).mockReturnValue('x'.repeat(12_000))
    mockCleanUpload()

    await main.run()

    const body = (axios.post as jest.Mock).mock.calls[0][1] as {
      changelog: string
    }
    expect(body.changelog).toHaveLength(10_000)
    expect(core.setFailed).not.toHaveBeenCalled()
  })

  // A run that dies between creating the version and finalizing the upload
  // leaves a version in state "created": it exists, it has no archive, and the
  // portal will not create that version string again. Re-running the release
  // has to finish that version, not fail on it.
  it('should continue a version an interrupted run left without an archive', async () => {
    ;(axios.post as jest.Mock)
      .mockRejectedValueOnce(
        portalError(400, { code: 'ASSET_VERSION_ALREADY_EXISTS' })
      )
      .mockResolvedValueOnce({ data: { chunks: [oneChunk] } })
      .mockResolvedValueOnce({ data: '' })
    ;(axios.get as jest.Mock).mockResolvedValueOnce({
      data: [
        { id: 111, version: '0.9.0', state: 'active' },
        { id: 777, version: '1.0.0', state: 'created' }
      ]
    })
    ;(axios.put as jest.Mock).mockResolvedValueOnce({
      headers: { etag: '"etag-1"' }
    })

    await main.run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(axios.get as jest.Mock).toHaveBeenCalledWith(
      `${API}/assets/123/versions`,
      withKey
    )
    expect(axios.post as jest.Mock).toHaveBeenCalledWith(
      `${API}/assets/123/versions/777/upload`,
      { file_size: 1024 },
      withKey
    )
    expect(axios.post as jest.Mock).toHaveBeenCalledWith(
      `${API}/assets/123/versions/777/upload/finalize`,
      { parts: [{ part_number: 1, etag: '"etag-1"' }] },
      withKey
    )
  })

  // The other side of that: a version that already has an archive must never
  // be reported as this run's upload.
  it('should stop when the version already has an archive on the portal', async () => {
    ;(axios.post as jest.Mock).mockRejectedValueOnce(
      portalError(400, { code: 'ASSET_VERSION_ALREADY_EXISTS' })
    )
    ;(axios.get as jest.Mock).mockResolvedValueOnce({
      data: [{ id: 777, version: '1.0.0', state: 'active' }]
    })

    await main.run()

    expect(core.setFailed).toHaveBeenCalledWith(
      expect.stringContaining('already on the portal (state "active")')
    )
    expect(axios.put as jest.Mock).not.toHaveBeenCalled()
    expect(axios.post as jest.Mock).toHaveBeenCalledTimes(1)
  })

  it('should name the portal error code when a request is refused', async () => {
    ;(axios.post as jest.Mock).mockRejectedValueOnce(
      portalError(400, {
        code: 'MAX_VERSIONS_REACHED',
        message: 'asset already has the maximum number of versions'
      })
    )

    await main.run()

    expect(core.setFailed).toHaveBeenCalledWith(
      'MAX_VERSIONS_REACHED: asset already has the maximum number of versions'
    )
  })

  it('should say so in plain words when the key is rejected', async () => {
    ;(axios.post as jest.Mock).mockRejectedValueOnce(
      portalError(401, { error: 'unauthorized' })
    )

    await main.run()

    expect(core.setFailed).toHaveBeenCalledWith(
      expect.stringContaining('rejected the API key')
    )
    // One attempt: a wrong key does not get better by asking again.
    expect(axios.post as jest.Mock).toHaveBeenCalledTimes(1)
  })

  it('should wait and ask again when the portal rate-limits a request', async () => {
    ;(axios.post as jest.Mock)
      .mockRejectedValueOnce(portalError(429, { code: 'TOO_MANY_REQUESTS' }))
      .mockResolvedValueOnce({ data: { id: 456, state: 'created' } })
      .mockResolvedValueOnce({ data: { chunks: [oneChunk] } })
      .mockResolvedValueOnce({ data: '' })
    ;(axios.put as jest.Mock).mockResolvedValueOnce({
      headers: { etag: '"etag-1"' }
    })

    jest.useFakeTimers()
    try {
      const running = main.run()
      await jest.advanceTimersByTimeAsync(15_000)
      await running
    } finally {
      jest.useRealTimers()
    }

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(axios.post as jest.Mock).toHaveBeenCalledTimes(4)
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('failed (429). Retrying in 15s')
    )
  })

  // Creating a version is not repeated after a 5xx: the first attempt may have
  // gone through. (If it did, the next run continues that version.)
  it('should not repeat the create request after a server error', async () => {
    ;(axios.post as jest.Mock).mockRejectedValueOnce(
      portalError(500, { code: 'INTERNAL', message: 'internal error' })
    )

    await main.run()

    expect(axios.post as jest.Mock).toHaveBeenCalledTimes(1)
    expect(core.setFailed).toHaveBeenCalledWith('INTERNAL: internal error')
    // What the release card's failure explanation reads: the stage that broke
    // and the error, with no version id because none was created.
    const outputs = Object.fromEntries(
      (core.setOutput as jest.Mock).mock.calls as [string, string][]
    )
    expect(outputs.upload_path).toBe('api')
    expect(outputs.stage).toBe('create-version')
    expect(outputs.error).toBe('[500] INTERNAL: internal error')
    expect(outputs.version_id).toBeUndefined()
  })

  // Upload URLs are short-lived. Storage answers an expired one with 403, and
  // the remedy the reference gives is to begin the upload again.
  it('should begin the upload again when storage refuses an expired URL', async () => {
    const freshChunk = { ...oneChunk, upload_url: 'https://storage/part-1b' }
    ;(axios.post as jest.Mock)
      .mockResolvedValueOnce({ data: { id: 456, state: 'created' } })
      .mockResolvedValueOnce({ data: { chunks: [oneChunk] } })
      .mockResolvedValueOnce({ data: { chunks: [freshChunk] } })
      .mockResolvedValueOnce({ data: '' })
    ;(axios.put as jest.Mock)
      .mockRejectedValueOnce(
        portalError(403, 'Request has expired', 'https://storage/part-1')
      )
      .mockResolvedValueOnce({ headers: { etag: '"etag-1b"' } })

    await main.run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('Beginning the upload again')
    )
    expect(axios.put as jest.Mock).toHaveBeenLastCalledWith(
      'https://storage/part-1b',
      expect.anything(),
      expect.anything()
    )
    expect(axios.post as jest.Mock).toHaveBeenLastCalledWith(
      `${API}/assets/123/versions/456/upload/finalize`,
      { parts: [{ part_number: 1, etag: '"etag-1b"' }] },
      withKey
    )
  })

  it('should give up after three rounds of expired URLs', async () => {
    ;(axios.post as jest.Mock)
      .mockResolvedValueOnce({ data: { id: 456, state: 'created' } })
      .mockResolvedValue({ data: { chunks: [oneChunk] } })
    ;(axios.put as jest.Mock).mockRejectedValue(
      portalError(403, 'Request has expired', 'https://storage/part-1')
    )

    await main.run()

    expect(axios.put as jest.Mock).toHaveBeenCalledTimes(3)
    expect(core.setFailed).toHaveBeenCalled()
  })

  // The official API reports the uploaded version's own state, so "live" is
  // read, not inferred from a neighbouring version — and pruning still waits
  // for it.
  it('should poll the version status until active, then prune', async () => {
    mockInputs({ deleteOlderVersions: 'true', keepVersions: '1' })
    mockCleanUpload()

    const order: string[] = []
    ;(axios.get as jest.Mock).mockImplementation(async (url: unknown) => {
      await Promise.resolve()
      if (String(url).endsWith('/status')) {
        order.push('status')
        const polls = order.filter(step => step === 'status').length
        return { data: { status: polls < 2 ? 'submitted' : 'active' } }
      }
      order.push('list')
      return {
        data: [
          { id: 456, version: '1.0.0', created_at: '2026-01-02' },
          { id: 111, version: '0.9.0', created_at: '2026-01-01' }
        ]
      }
    })
    ;(axios.delete as jest.Mock).mockImplementation(async () => {
      await Promise.resolve()
      order.push('delete')
      return { data: '' }
    })

    jest.useFakeTimers()
    try {
      const running = main.run()
      await jest.advanceTimersByTimeAsync(15_000)
      await running
    } finally {
      jest.useRealTimers()
    }

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(order).toEqual(['status', 'status', 'list', 'delete'])
    expect(axios.get as jest.Mock).toHaveBeenCalledWith(
      `${API}/assets/123/versions/456/status`,
      withKey
    )
    expect(axios.delete as jest.Mock).toHaveBeenCalledTimes(1)
    expect(axios.delete as jest.Mock).toHaveBeenCalledWith(
      `${API}/assets/123/versions/111`,
      withKey
    )
    expect(core.info).toHaveBeenCalledWith(
      'Escrow poll: uploaded state="active"'
    )
  })

  it('should fail the release when the portal rejects the version', async () => {
    mockInputs({ deleteOlderVersions: 'true', keepVersions: '1' })
    mockCleanUpload()
    ;(axios.get as jest.Mock)
      .mockResolvedValueOnce({ data: { status: 'invalid' } })
      .mockResolvedValueOnce({
        data: {
          id: 456,
          version: '1.0.0',
          state: 'invalid',
          errors: { manifest: ['fxmanifest.lua has no matching version'] }
        }
      })

    await main.run()

    expect(core.setFailed).toHaveBeenCalledWith(
      expect.stringContaining('The portal rejected version 1.0.0')
    )
    expect(core.setFailed).toHaveBeenCalledWith(
      expect.stringContaining('fxmanifest.lua has no matching version')
    )
    // Nothing is pruned for a version customers cannot download.
    expect(axios.delete as jest.Mock).not.toHaveBeenCalled()
    const outputs = Object.fromEntries(
      (core.setOutput as jest.Mock).mock.calls as [string, string][]
    )
    expect(outputs.stage).toBe('escrow')
    expect(outputs.version_id).toBe('456')
    expect(outputs.error).toContain('fxmanifest.lua has no matching version')
  })

  it('should wait out the last-active guard when pruning', async () => {
    mockInputs({ deleteOlderVersions: 'true', keepVersions: '1' })
    mockCleanUpload()
    ;(axios.get as jest.Mock)
      .mockResolvedValueOnce({ data: { status: 'active' } })
      .mockResolvedValueOnce({
        data: [
          { id: 456, version: '1.0.0', created_at: '2026-01-02' },
          { id: 111, version: '0.9.0', created_at: '2026-01-01' }
        ]
      })
    ;(axios.delete as jest.Mock)
      .mockRejectedValueOnce(
        portalError(400, { code: 'LAST_ACTIVE_ASSET_VERSION' })
      )
      .mockResolvedValueOnce({ data: '' })

    jest.useFakeTimers()
    try {
      const running = main.run()
      await jest.advanceTimersByTimeAsync(15_000)
      await running
    } finally {
      jest.useRealTimers()
    }

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(axios.delete as jest.Mock).toHaveBeenCalledTimes(2)
  })

  it('should delete rejected versions before creating the new one', async () => {
    mockInputs({ deleteInvalidVersions: 'true' })
    mockCleanUpload()
    ;(axios.get as jest.Mock).mockResolvedValueOnce({
      data: [
        {
          id: 113,
          version: '1.1.18',
          state: 'invalid',
          created_at: '2026-12-18'
        },
        {
          id: 112,
          version: '1.1.17',
          state: 'invalid',
          created_at: '2026-12-17'
        },
        {
          id: 111,
          version: '1.1.16',
          state: 'active',
          created_at: '2026-12-01'
        }
      ]
    })
    ;(axios.delete as jest.Mock).mockResolvedValue({ data: '' })

    await main.run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(axios.get as jest.Mock).toHaveBeenCalledWith(
      `${API}/assets/123/versions`,
      withKey
    )
    expect(axios.delete as jest.Mock).toHaveBeenCalledTimes(2)
    expect(axios.delete as jest.Mock).toHaveBeenCalledWith(
      `${API}/assets/123/versions/113`,
      withKey
    )
    expect(axios.delete as jest.Mock).toHaveBeenCalledWith(
      `${API}/assets/123/versions/112`,
      withKey
    )
    // The live version stays.
    expect(axios.delete as jest.Mock).not.toHaveBeenCalledWith(
      `${API}/assets/123/versions/111`,
      withKey
    )
    // Both deletes happen before the version is created.
    const firstPost = Math.min(
      ...(axios.post as jest.Mock).mock.invocationCallOrder
    )
    const lastDelete = Math.max(
      ...(axios.delete as jest.Mock).mock.invocationCallOrder
    )
    expect(lastDelete).toBeLessThan(firstPost)
    expect(axios.post as jest.Mock).toHaveBeenCalledTimes(3)
  })

  it('should upload anyway when a rejected version cannot be deleted', async () => {
    mockInputs({ deleteInvalidVersions: 'true' })
    mockCleanUpload()
    ;(axios.get as jest.Mock).mockResolvedValueOnce({
      data: [
        {
          id: 112,
          version: '1.1.17',
          state: 'invalid',
          created_at: '2026-12-17'
        }
      ]
    })
    ;(axios.delete as jest.Mock).mockRejectedValueOnce(
      portalError(
        400,
        { code: 'SOMETHING_ELSE' },
        `${API}/assets/123/versions/112`
      )
    )

    await main.run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('Could not delete rejected version 1.1.17')
    )
    expect(axios.post as jest.Mock).toHaveBeenCalledTimes(3)
  })

  it('should not look for rejected versions unless asked to', async () => {
    mockCleanUpload()

    await main.run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(axios.get as jest.Mock).not.toHaveBeenCalled()
    expect(axios.delete as jest.Mock).not.toHaveBeenCalled()
  })

  it('should find the asset by name across pages', async () => {
    mockInputs({ assetId: '', assetName: 'my-asset' })
    ;(axios.get as jest.Mock)
      .mockResolvedValueOnce({
        data: {
          metadata: { current_page: 1, total_pages: 2, page_size: 100 },
          assets: [{ id: 1, name: 'my-asset-2', versions: [] }]
        }
      })
      .mockResolvedValueOnce({
        data: {
          metadata: { current_page: 2, total_pages: 2, page_size: 100 },
          assets: [{ id: 789, name: 'my-asset', versions: [] }]
        }
      })
    mockCleanUpload()

    await main.run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(axios.get as jest.Mock).toHaveBeenNthCalledWith(
      2,
      `${API}/assets?page=2&size=100`,
      withKey
    )
    expect(axios.post as jest.Mock).toHaveBeenNthCalledWith(
      1,
      `${API}/assets/789/versions`,
      expect.anything(),
      withKey
    )
  })

  it('should fail when no asset of the account has that name', async () => {
    mockInputs({ assetId: '', assetName: 'my-asset' })
    ;(axios.get as jest.Mock).mockResolvedValueOnce({
      data: {
        metadata: { current_page: 1, total_pages: 1, page_size: 100 },
        assets: [{ id: 1, name: 'other', versions: [] }]
      }
    })

    await main.run()

    expect(core.setFailed).toHaveBeenCalledWith(
      expect.stringContaining('No asset named "my-asset"')
    )
    expect(axios.post as jest.Mock).not.toHaveBeenCalled()
  })

  it('should only check the key when skipUpload is true', async () => {
    mockInputs({ skipUpload: 'true' })
    ;(axios.get as jest.Mock).mockResolvedValueOnce({
      data: { metadata: {}, assets: [] }
    })

    await main.run()

    expect(axios.get as jest.Mock).toHaveBeenCalledWith(
      `${API}/assets?page=1&size=1`,
      withKey
    )
    expect(core.info).toHaveBeenCalledWith(
      'API key accepted. Skipping upload...'
    )
    expect(axios.post as jest.Mock).not.toHaveBeenCalled()
    expect(puppeteer.launch as jest.Mock).not.toHaveBeenCalled()
  })
})
