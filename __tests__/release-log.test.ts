import { describe, it, expect, beforeEach } from '@jest/globals'
import {
  axiosMock,
  coreMock,
  registerAxiosMock,
  registerCoreMock,
  resetPackageMocks
} from './helpers/mocks.js'

// The release log: one NEW Discord message per step, in order. Only axios is
// mocked, so these tests pin the exact messages Discord receives, and the
// shape the service bot's "Post to #changelog" button parses.

registerCoreMock()
registerAxiosMock()

const log = await import('../src/release-log.js')

const WEBHOOK = 'https://discord.com/api/webhooks/123/tok'

const facts = (): import('../src/release-log.js').ReleaseFacts => ({
  repo: 'TStudio3d/tstudio_cafe_marina',
  version: '1.0.3',
  assetId: '1158375',
  notes: '[/] fix bulb corona',
  path: 'api',
  releaseUrl:
    'https://github.com/TStudio3d/tstudio_cafe_marina/releases/tag/v1.0.3',
  runUrl: 'https://github.com/TStudio3d/tstudio_cafe_marina/actions/runs/9'
})

type Call = [string, Record<string, unknown>]
type Embed = {
  title: string
  description: string
  footer: { text: string }
  fields: { name: string; value: string }[]
}
type Row = { components: { custom_id?: string; label: string }[] }

const posts = (): Call[] => axiosMock.post.mock.calls as unknown as Call[]
const embedOf = (c: Call): Embed => (c[1].embeds as Embed[])[0]

function axiosError(status: number): Error {
  return Object.assign(new Error(`HTTP ${status}`), {
    isAxiosError: true,
    response: { status }
  })
}

beforeEach(() => {
  resetPackageMocks()
  axiosMock.isAxiosError.mockImplementation(
    (e: unknown) => !!(e as { isAxiosError?: boolean })?.isAxiosError
  )
  axiosMock.post.mockResolvedValue({ data: { id: '777' } } as never)
  axiosMock.get.mockResolvedValue({ data: { application_id: null } } as never)
})

describe('formatting', () => {
  it('formats sizes and durations the way people read them', () => {
    expect(log.formatBytes(65_300_000)).toBe('62.3 MB')
    expect(log.formatBytes(2048)).toBe('2 KB')
    expect(log.formatDuration(48)).toBe('48 s')
    expect(log.formatDuration(192)).toBe('3 min 12 s')
    expect(log.formatDuration(600)).toBe('10 min')
    expect(log.formatDuration(3720)).toBe('1 h 02 min')
  })

  it('reads every ping form and rejects anything else', () => {
    expect(log.parsePing('<@&42>')).toEqual({
      mention: '<@&42>',
      allowed: { roles: ['42'] }
    })
    expect(log.parsePing('role:42')?.mention).toBe('<@&42>')
    expect(log.parsePing('<@!7>')).toEqual({
      mention: '<@7>',
      allowed: { users: ['7'] }
    })
    expect(log.parsePing('@here')).toEqual({
      mention: '@here',
      allowed: { parse: ['everyone'] }
    })
    expect(log.parsePing('')).toBeUndefined()
    expect(log.parsePing('42')).toBeUndefined()
  })

  it('keeps the webhook query (thread_id) when posting', () => {
    expect(log.executeUrl(`${WEBHOOK}?thread_id=5`)).toBe(
      `${WEBHOOK}?thread_id=5&wait=true&with_components=true`
    )
  })

  it('every step status is a single paragraph', () => {
    for (const step of ['uploading', 'escrow', 'live', 'not-live'] as const)
      expect(
        log.statusLine(step, { ...facts(), timeoutSeconds: 3600 })
      ).not.toContain('\n')
  })
})

describe('ReleaseLog', () => {
  it('posts every step as its own message, in order, and edits nothing', async () => {
    const l = new log.ReleaseLog(WEBHOOK, '@here', facts())
    await l.uploading(65_300_000)
    await l.uploaded(40)
    await l.finish(true, 112, 3600)

    expect(axiosMock.patch).not.toHaveBeenCalled()
    const all = posts()
    expect(all).toHaveLength(3)
    expect(all.map(c => embedOf(c).fields[0].value)).toEqual([
      '⬆️ Uploading',
      '⏳ In escrow',
      '🟢 Live'
    ])
    expect(embedOf(all[0]).description).toBe(
      '⬆️ Uploading 62.3 MB to the Cfx.re portal through the Portal API (key).'
    )
    expect(embedOf(all[1]).description).toContain('Uploaded in 40 s')
    // Progress steps stay compact: no notes, and nobody is mentioned.
    expect(embedOf(all[0]).description).not.toContain('bulb')
    for (const c of all) {
      expect(c[0]).toBe(log.executeUrl(WEBHOOK))
      expect(c[1].content).toBeUndefined()
      expect(c[1].allowed_mentions).toEqual({ parse: [] })
    }
  })

  it('the live message keeps the shape the changelog button reads', async () => {
    axiosMock.get.mockResolvedValue({
      data: { application_id: '99' }
    } as never)
    const l = new log.ReleaseLog(WEBHOOK, '@here', facts())
    l.facts.zipBytes = 65_300_000
    l.facts.uploadSeconds = 40
    await l.finish(true, 112, 3600)

    const call = posts()[0]
    const embed = embedOf(call)
    expect(embed.title).toBe('tstudio_cafe_marina v1.0.3')
    expect(embed.footer.text).toBe('TStudio3d/tstudio_cafe_marina')
    const field = (n: string): string | undefined =>
      embed.fields.find(x => x.name === n)?.value
    expect(field('Version')).toBe('v1.0.3')
    expect(field('Asset')).toBe('`1158375`')
    expect(field('Upload path')).toBe('Portal API (key)')
    expect(field('Zip')).toBe('62.3 MB')
    expect(field('Upload time')).toBe('40 s')
    expect(field('Escrow time')).toBe('1 min 52 s')
    // The bot takes everything after the FIRST blank line as the notes.
    const gap = embed.description.indexOf('\n\n')
    expect(embed.description.slice(gap + 2)).toBe('[/] fix bulb corona')
    // ...and looks for its button at components[0].components[0].
    const row = (call[1].components as Row[])[0]
    expect(row.components[0].custom_id).toBe('changelog:post')
    expect(row.components.map(b => b.label)).toEqual([
      'Post to #changelog',
      'Release notes',
      'View run'
    ])
    expect(call[1].content).toBeUndefined()
  })

  it('not live in time: one message that mentions the ping', async () => {
    const l = new log.ReleaseLog(WEBHOOK, '@here', facts())
    await l.finish(false, 3600, 3600)

    expect(posts()).toHaveLength(1)
    const call = posts()[0]
    expect(call[1].content).toBe('@here')
    expect(call[1].allowed_mentions).toEqual({ parse: ['everyone'] })
    expect(embedOf(call).fields[0].value).toBe('⚠️ Not live yet')
    expect(embedOf(call).description).toContain(
      'still not live after 1 h 00 min'
    )
  })

  it('warns about a ping it cannot read and posts without it', async () => {
    const l = new log.ReleaseLog(WEBHOOK, 'the team', facts())
    await l.finish(false, 3600, 3600)
    expect(posts()[0][1].content).toBeUndefined()
    expect(coreMock.warning).toHaveBeenCalledWith(
      expect.stringContaining('not a mention I understand')
    )
  })

  it('drops only the changelog button when Discord refuses it (400)', async () => {
    axiosMock.get.mockResolvedValue({
      data: { application_id: '99' }
    } as never)
    axiosMock.post.mockRejectedValueOnce(axiosError(400) as never)
    const l = new log.ReleaseLog(WEBHOOK, '', facts())
    await l.finish(true, 30, 3600)

    expect(posts()).toHaveLength(2)
    const labels = (posts()[1][1].components as Row[])[0].components.map(
      b => b.label
    )
    expect(labels).toEqual(['Release notes', 'View run'])
  })

  it('never fails the release when Discord is down', async () => {
    axiosMock.post.mockRejectedValue(axiosError(500) as never)
    const l = new log.ReleaseLog(WEBHOOK, '', facts())
    await expect(l.uploading(1000)).resolves.toBeUndefined()
    expect(coreMock.warning).toHaveBeenCalledWith(
      expect.stringContaining('non-fatal')
    )
  })

  it('posts nothing without a webhook', async () => {
    const l = new log.ReleaseLog('', '@here', facts())
    await l.uploading(1000)
    await l.finish(false, 1, 1)
    expect(axiosMock.post).not.toHaveBeenCalled()
  })
})
