/* eslint-disable @typescript-eslint/unbound-method */
import { jest, describe, it, expect, beforeEach } from '@jest/globals'
import {
  registerAxiosMock,
  registerCoreMock,
  resetPackageMocks
} from './helpers/mocks.js'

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

function mockEmptyUpload(): void {
  fsMock.statSync.mockReturnValue({ size: 0 })
  fsMock.createReadStream.mockReturnValue({
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        await Promise.resolve()
        return { done: true, value: undefined }
      }
    })
  })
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

describe('main', () => {
  let browserMock: {
    newPage: jest.Mock
    close: jest.Mock
    setCookie: jest.Mock
    cookies: jest.Mock
  }
  let pageMock: {
    goto: jest.Mock
    evaluate: jest.Mock
    url: jest.Mock
    close: jest.Mock
  }

  beforeEach(() => {
    resetPackageMocks()
    Object.values(utilsMock).forEach(mock => mock.mockReset())
    Object.values(fsMock).forEach(mock => mock.mockReset())
    mockEmptyUpload()

    pageMock = {
      goto: jest.fn(),
      evaluate: jest.fn(),
      url: jest.fn().mockReturnValue('https://portal.cfx.re'),
      close: jest.fn()
    }

    browserMock = {
      newPage: jest.fn().mockResolvedValue(pageMock),
      close: jest.fn(),
      setCookie: jest.fn(),
      cookies: jest
        .fn()
        .mockResolvedValue([{ name: '_t', value: 'test-cookie' }])
    }
    ;(puppeteer.launch as jest.Mock).mockResolvedValue(browserMock)
    ;(utils.preparePuppeteer as jest.Mock).mockResolvedValue('/chrome')
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      switch (name) {
        case 'chunkSize':
          return '1024'
        case 'maxRetries':
          return '3'
        case 'makeZip':
          return 'false'
        case 'skipUpload':
          return 'false'
        case 'deleteOlderVersions':
          return 'false'
        case 'beta':
          return 'false'
        default:
          return ''
      }
    })
    ;(utils.getUrl as jest.Mock).mockImplementation((type: string) => {
      if (type === 'SSO') return 'https://sso-url'
      return `https://api/${type}`
    })
  })

  it('should fail if maxRetries is not a number', async () => {
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      if (name === 'maxRetries') return 'invalid'
      if (name === 'chunkSize') return '1024'
      return ''
    })

    await main.run()

    expect(core.setFailed).toHaveBeenCalledWith(
      'Invalid max retries. Must be a number.'
    )
  })

  it('should set beta to true if beta input is true', async () => {
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      switch (name) {
        case 'assetId':
          return '123'
        case 'zipPath':
          return 'test.zip'
        case 'beta':
          return 'true'
        case 'chunkSize':
          return '1024'
        case 'maxRetries':
          return '1'
        default:
          return ''
      }
    })

    pageMock.evaluate.mockResolvedValueOnce({ url: 'https://forum-redirect' })
    pageMock.url.mockReturnValue('https://portal.cfx.re')
    ;(utils.getFxManifestVersion as jest.Mock).mockReturnValue('1.0.0')
    ;(utils.getChangelog as jest.Mock).mockReturnValue('test changelog')
    ;(fs.statSync as jest.Mock).mockReturnValue({ size: 0 })
    ;(axios.post as jest.Mock).mockResolvedValue({
      data: { asset_id: 123, version_id: 456, errors: null, parts: [] }
    })

    await main.run()

    expect(axios.post as jest.Mock).toHaveBeenCalledWith(
      expect.stringContaining('REUPLOAD'),
      expect.objectContaining({ release_candidate: true }),
      expect.anything()
    )
  })

  it('should successfully complete the upload flow', async () => {
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      switch (name) {
        case 'assetId':
          return '123'
        case 'zipPath':
          return 'test.zip'
        case 'cookie':
          return 'test-cookie'
        case 'chunkSize':
          return '1024'
        case 'maxRetries':
          return '1'
        // No API key: these tests cover the cookie login.
        case 'apiKey':
          return ''
        default:
          return 'false'
      }
    })

    pageMock.evaluate.mockResolvedValueOnce({ url: 'https://forum-redirect' })
    pageMock.url.mockReturnValue('https://portal.cfx.re')
    ;(utils.getFxManifestVersion as jest.Mock).mockReturnValue('1.0.0')
    ;(utils.getChangelog as jest.Mock).mockReturnValue('test changelog')
    ;(axios.post as jest.Mock).mockResolvedValue({
      data: {
        asset_id: 123,
        version_id: 456,
        errors: null,
        parts: []
      }
    })
    ;(fs.statSync as jest.Mock).mockReturnValue({ size: 2048 })
    ;(fs.createReadStream as jest.Mock).mockReturnValue({
      [Symbol.asyncIterator]: async function* () {
        await Promise.resolve()
        yield Buffer.from('chunk1')
        yield Buffer.from('chunk2')
      }
    })

    await main.run()

    expect(utils.preparePuppeteer).toHaveBeenCalled()
    expect(puppeteer.launch as jest.Mock).toHaveBeenCalledWith(
      expect.objectContaining({
        executablePath: '/chrome'
      })
    )
    expect(pageMock.goto).toHaveBeenCalledWith(
      'https://sso-url',
      expect.anything()
    )
    expect(core.info).toHaveBeenCalledWith(
      'Redirected to CFX Portal. Uploading file ...'
    )
    expect(browserMock.close).toHaveBeenCalled()
  })

  // Since 2026-12 the portal takes the file in parts: re-upload creates the
  // version, BEGIN_UPLOAD returns a presigned URL per part, every part is PUT
  // there, and FINALIZE_UPLOAD gets the ETags. A single flaky part must not
  // fail the release (tstudio_gasstations saw a 503 on 2026-12-02), so these
  // tests pin down which failures are worth another try.
  const onePart = {
    part_number: 1,
    url: 'https://storage/part-1',
    byte_range_start: 0,
    byte_range_end: 1024
  }

  function mockSinglePartUpload(maxRetries: string): void {
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      switch (name) {
        case 'assetId':
          return '123'
        case 'zipPath':
          return 'test.zip'
        case 'cookie':
          return 'test-cookie'
        case 'maxRetries':
          return maxRetries
        // Keep these tests about the upload alone: an empty webhook skips the
        // escrow wait and the Discord post, so axios.post counts only upload
        // traffic.
        case 'discordWebhook':
          return ''
        // No API key: these tests cover the cookie login.
        case 'apiKey':
          return ''
        default:
          return 'false'
      }
    })

    pageMock.evaluate.mockResolvedValueOnce({ url: 'https://forum-redirect' })
    pageMock.url.mockReturnValue('https://portal.cfx.re')
    ;(utils.getFxManifestVersion as jest.Mock).mockReturnValue('1.0.0')
    ;(utils.getChangelog as jest.Mock).mockReturnValue('test changelog')
    ;(axios.isAxiosError as jest.Mock).mockReturnValue(true)
    ;(fs.statSync as jest.Mock).mockReturnValue({ size: 1024 })
    ;(fs.createReadStream as jest.Mock).mockReturnValue({})
    ;(axios.post as jest.Mock)
      // startReupload
      .mockResolvedValueOnce({
        data: { asset_id: 123, version_id: 456, errors: null }
      })
      // BEGIN_UPLOAD
      .mockResolvedValueOnce({ data: { parts: [onePart] } })
      // FINALIZE_UPLOAD
      .mockResolvedValueOnce({ data: {} })
  }

  function portalError(status: number): unknown {
    return {
      response: { status, data: { error: 'stream timeout' } },
      message: `Request failed with status code ${status}`
    }
  }

  it('should upload each part to its presigned URL and finalize with the ETags', async () => {
    mockSinglePartUpload('3')
    ;(axios.put as jest.Mock).mockResolvedValueOnce({
      headers: { etag: '"etag-1"' }
    })

    await main.run()

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(axios.post as jest.Mock).toHaveBeenCalledWith(
      'https://api/BEGIN_UPLOAD',
      { size: 1024 },
      expect.anything()
    )
    // byte_range_end is exclusive, createReadStream's end is inclusive.
    expect(fs.createReadStream as jest.Mock).toHaveBeenCalledWith('test.zip', {
      start: 0,
      end: 1023
    })
    // No portal cookie and no content type on the storage PUT.
    expect(axios.put as jest.Mock).toHaveBeenCalledWith(
      'https://storage/part-1',
      expect.anything(),
      expect.objectContaining({
        headers: { 'Content-Length': 1024, 'Content-Type': false }
      })
    )
    expect(axios.post as jest.Mock).toHaveBeenCalledWith(
      'https://api/FINALIZE_UPLOAD',
      { uploaded_parts: [{ part_number: 1, etag: '"etag-1"' }] },
      expect.anything()
    )
    expect(core.info).toHaveBeenCalledWith('Upload completed.')
  })

  it('should retry a part that fails with a transient error', async () => {
    mockSinglePartUpload('3')
    ;(axios.put as jest.Mock)
      .mockRejectedValueOnce(portalError(503))
      .mockResolvedValueOnce({ headers: { etag: '"etag-1"' } })

    jest.useFakeTimers()
    try {
      const running = main.run()
      // First part retry backs off 2s.
      await jest.advanceTimersByTimeAsync(2000)
      await running
    } finally {
      jest.useRealTimers()
    }

    // 2 part attempts; startReupload + BEGIN_UPLOAD + FINALIZE_UPLOAD
    expect(axios.put as jest.Mock).toHaveBeenCalledTimes(2)
    expect(axios.post as jest.Mock).toHaveBeenCalledTimes(3)
    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.info).toHaveBeenCalledWith('Upload completed.')
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('Part 1 failed (503)')
    )
  })

  it('should not retry a part the storage rejects with a 4xx', async () => {
    mockSinglePartUpload('5')
    // 403 is the storage refusing the request itself (e.g. an expired URL).
    ;(axios.put as jest.Mock).mockRejectedValueOnce(portalError(403))

    await main.run()

    // Exactly one part attempt, then out: no FINALIZE_UPLOAD.
    expect(axios.put as jest.Mock).toHaveBeenCalledTimes(1)
    expect(axios.post as jest.Mock).toHaveBeenCalledTimes(2)
    expect(core.warning).not.toHaveBeenCalledWith(
      expect.stringContaining('Retrying in')
    )
    expect(core.setFailed).toHaveBeenCalled()
  })

  it('should fail when the storage returns no ETag', async () => {
    mockSinglePartUpload('1')
    ;(axios.put as jest.Mock).mockResolvedValueOnce({ headers: {} })

    await main.run()

    expect(axios.post as jest.Mock).toHaveBeenCalledTimes(2)
    expect(core.setFailed).toHaveBeenCalled()
  })

  // Pruning deletes the settled versions the liveness check uses as its
  // reference, so it has to happen AFTER escrow is confirmed. Getting this
  // backwards does not break the upload — it makes the Discord notice claim the
  // version is live seconds after the last chunk. Ordering is the whole fix.
  it('should wait for escrow before pruning older versions', async () => {
    const order: string[] = []
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      switch (name) {
        case 'assetId':
          return '123'
        case 'zipPath':
          return 'test.zip'
        case 'cookie':
          return 'test-cookie'
        case 'chunkSize':
          return '1024'
        case 'maxRetries':
          return '1'
        case 'deleteOlderVersions':
          return 'true'
        case 'keepVersions':
          return '1'
        default:
          return ''
      }
    })

    pageMock.evaluate.mockResolvedValueOnce({ url: 'https://forum-redirect' })
    pageMock.url.mockReturnValue('https://portal.cfx.re')
    ;(utils.getFxManifestVersion as jest.Mock).mockReturnValue('1.0.0')
    ;(utils.getChangelog as jest.Mock).mockReturnValue('test changelog')
    ;(axios.post as jest.Mock).mockResolvedValue({
      data: { asset_id: 123, version_id: 456, errors: null, parts: [] }
    })
    ;(core.info as jest.Mock).mockImplementation((message: unknown) => {
      if (
        typeof message === 'string' &&
        message.startsWith('Waiting for the new version')
      ) {
        order.push('escrow-wait')
      }
    })
    // Uploaded version already matches the settled reference, so the poll
    // resolves on its first pass and the test needs no timer control.
    ;(utils.getAssetVersions as jest.Mock).mockResolvedValue([
      { id: 456, version: '1.0.0', state: 'active', created_at: '2026-01-02' },
      { id: 111, version: '0.9.0', state: 'active', created_at: '2026-01-01' }
    ])
    ;(utils.deleteAssetVersion as jest.Mock).mockImplementation(async () => {
      order.push('prune')
      await Promise.resolve()
    })

    await main.run()

    expect(order[0]).toBe('escrow-wait')
    expect(order).toContain('prune')
    expect(utils.deleteAssetVersion as jest.Mock).toHaveBeenCalledWith(
      '123',
      111,
      expect.anything()
    )
  })

  it('should resolve assetId from assetName if assetId is not provided', async () => {
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      switch (name) {
        case 'assetName':
          return 'my-asset'
        case 'zipPath':
          return 'test.zip'
        case 'cookie':
          return 'test-cookie'
        case 'chunkSize':
          return '1024'
        case 'maxRetries':
          return '1'
        default:
          return ''
      }
    })

    pageMock.evaluate.mockResolvedValueOnce({ url: 'https://forum-redirect' })
    pageMock.url.mockReturnValue('https://portal.cfx.re')
    ;(utils.resolveAssetId as jest.Mock).mockResolvedValue('789')
    ;(utils.getFxManifestVersion as jest.Mock).mockReturnValue('1.0.0')
    ;(utils.getChangelog as jest.Mock).mockReturnValue('test changelog')
    ;(axios.post as jest.Mock).mockResolvedValue({
      data: {
        asset_id: 789,
        version_id: 101,
        errors: null,
        parts: []
      }
    })

    await main.run()

    expect(utils.resolveAssetId as jest.Mock).toHaveBeenCalledWith(
      'my-asset',
      expect.anything()
    )
    expect(core.info).toHaveBeenCalledWith(
      'Redirected to CFX Portal. Uploading file ...'
    )
  })

  it('should use provided zipPath and not call zipAsset', async () => {
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      switch (name) {
        case 'assetId':
          return '123'
        case 'zipPath':
          return 'provided.zip'
        case 'chunkSize':
          return '1024'
        case 'maxRetries':
          return '1'
        default:
          return ''
      }
    })

    pageMock.evaluate.mockResolvedValueOnce({ url: 'https://forum-redirect' })
    pageMock.url.mockReturnValue('https://portal.cfx.re')
    ;(utils.getFxManifestVersion as jest.Mock).mockReturnValue('1.0.0')
    ;(axios.post as jest.Mock).mockResolvedValue({
      data: { asset_id: 123, version_id: 456, errors: null, parts: [] }
    })

    await main.run()

    expect(utils.zipAsset).not.toHaveBeenCalled()
    expect(core.info).toHaveBeenCalledWith(
      'Redirected to CFX Portal. Uploading file ...'
    )
  })

  it('should delete older versions if deleteOlderVersions is true', async () => {
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      switch (name) {
        case 'assetId':
          return '123'
        case 'zipPath':
          return 'test.zip'
        case 'cookie':
          return 'test-cookie'
        case 'chunkSize':
          return '1024'
        case 'maxRetries':
          return '1'
        case 'deleteOlderVersions':
          return 'true'
        case 'makeZip':
        case 'skipUpload':
        case 'beta':
          return 'false'
        default:
          return ''
      }
    })

    pageMock.evaluate.mockResolvedValueOnce({ url: 'https://forum-redirect' })
    pageMock.url.mockReturnValue('https://portal.cfx.re')
    ;(utils.getFxManifestVersion as jest.Mock).mockReturnValue('1.0.0')
    ;(utils.getChangelog as jest.Mock).mockReturnValue('test changelog')
    ;(axios.post as jest.Mock).mockResolvedValue({
      data: {
        asset_id: 123,
        version_id: 456,
        errors: null,
        parts: []
      }
    })
    ;(utils.getAssetVersions as jest.Mock).mockResolvedValue([
      { id: 456, version: '1.0.0' },
      { id: 111, version: '0.9.0' }
    ])

    await main.run()

    expect(core.info).toHaveBeenCalledWith('Deleting older versions ...')
    expect(utils.deleteAssetVersion).toHaveBeenCalledWith(
      '123',
      111,
      expect.anything()
    )
    expect(utils.deleteAssetVersion).not.toHaveBeenCalledWith(
      '123',
      456,
      expect.anything()
    )
  })

  it('should skip upload if skipUpload is true', async () => {
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      if (name === 'skipUpload') return 'true'
      if (name === 'chunkSize') return '1024'
      if (name === 'maxRetries') return '1'
      return ''
    })

    pageMock.evaluate.mockResolvedValueOnce({ url: 'https://forum-redirect' })
    pageMock.url.mockReturnValue('https://portal.cfx.re')

    await main.run()

    expect(core.info).toHaveBeenCalledWith('Redirected to CFX Portal.')
    expect(core.info).toHaveBeenCalledWith('Skipping upload...')
    expect(axios.post).not.toHaveBeenCalled()
  })

  it('should handle axios errors gracefully', async () => {
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      if (name === 'chunkSize') return '1024'
      if (name === 'maxRetries') return '1'
      if (name === 'assetId') return '123'
      if (name === 'zipPath') return 'test.zip'
      return ''
    })

    pageMock.evaluate.mockResolvedValueOnce({ url: 'https://forum-redirect' })
    pageMock.url.mockReturnValue('https://portal.cfx.re')

    const mockError = new Error('API Error')
    const axiosError = mockError as unknown as {
      response: { status: number; data: { message: string } }
    }
    axiosError.response = {
      status: 500,
      data: { message: 'Internal Server Error' }
    }
    ;(axios.isAxiosError as unknown as jest.Mock).mockReturnValue(true)
    ;(axios.post as jest.Mock).mockRejectedValueOnce(axiosError)
    ;(utils.getFxManifestVersion as jest.Mock).mockReturnValue('1.0.0')

    await main.run()

    expect(core.error).toHaveBeenCalledWith(
      expect.stringContaining('API Request failed [500]')
    )
  })
})
