import { jest, describe, it, expect, beforeEach } from '@jest/globals'
import {
  axiosMock,
  coreMock,
  registerAxiosMock,
  registerCoreMock,
  resetPackageMocks
} from './helpers/mocks.js'

// The release card: one Discord message per release that edits itself. Only
// axios is mocked, so these tests pin the exact requests Discord receives, and
// the card shape the service bot's "Post to #changelog" button parses.

registerCoreMock()
registerAxiosMock()

const card = await import('../src/release-card.js')

const WEBHOOK = 'https://discord.com/api/webhooks/123/tok'

const facts = (): import('../src/release-card.js').CardFacts => ({
  repo: 'TStudio3d/tstudio_cafe_marina',
  version: '1.0.2',
  assetId: '1158375',
  notes: '[/] fix bulb corona',
  path: 'api',
  releaseUrl:
    'https://github.com/TStudio3d/tstudio_cafe_marina/releases/tag/v1.0.2',
  runUrl: 'https://github.com/TStudio3d/tstudio_cafe_marina/actions/runs/9'
})

type Call = [string, Record<string, unknown>]
type Embed = {
  title: string
  description: string
  footer: { text: string }
  fields: { name: string; value: string }[]
  color: number
}
type Row = { components: { custom_id?: string; label: string }[] }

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
  axiosMock.patch.mockResolvedValue({ data: {} } as never)
  axiosMock.get.mockResolvedValue({ data: { application_id: null } } as never)
})

describe('formatting', () => {
  it('formats sizes and durations the way people read them', () => {
    expect(card.formatBytes(65_300_000)).toBe('62.3 MB')
    expect(card.formatBytes(2048)).toBe('2 KB')
    expect(card.formatDuration(48)).toBe('48 s')
    expect(card.formatDuration(192)).toBe('3 min 12 s')
    expect(card.formatDuration(600)).toBe('10 min')
    expect(card.formatDuration(3720)).toBe('1 h 02 min')
  })

  it('reads every ping form and rejects anything else', () => {
    expect(card.parsePing('<@&42>')).toEqual({
      mention: '<@&42>',
      allowed: { roles: ['42'] }
    })
    expect(card.parsePing('role:42')?.mention).toBe('<@&42>')
    expect(card.parsePing('<@!7>')).toEqual({
      mention: '<@7>',
      allowed: { users: ['7'] }
    })
    expect(card.parsePing('user:7')?.allowed).toEqual({ users: ['7'] })
    expect(card.parsePing('@here')?.allowed).toEqual({ parse: ['everyone'] })
    expect(card.parsePing('')).toBeUndefined()
    expect(card.parsePing('42')).toBeUndefined()
  })

  it('builds message URLs that keep the webhook query (thread_id)', () => {
    expect(card.messageUrl(`${WEBHOOK}?thread_id=5`, '9')).toBe(
      'https://discord.com/api/webhooks/123/tok/messages/9?thread_id=5&with_components=true'
    )
    expect(card.executeUrl(WEBHOOK)).toBe(
      `${WEBHOOK}?wait=true&with_components=true`
    )
  })
})

describe('the live card keeps the shape the changelog button reads', () => {
  it('title, footer, Version/Asset fields and "<status>\\n\\n<notes>"', () => {
    const f = { ...facts(), zipBytes: 65_300_000, uploadSeconds: 40 }
    f.escrowSeconds = 75
    const embed = card.buildEmbed('live', f) as unknown as Embed

    expect(embed.title).toBe('tstudio_cafe_marina v1.0.2')
    expect(embed.footer.text).toBe('TStudio3d/tstudio_cafe_marina')
    const field = (n: string): string | undefined =>
      embed.fields.find(x => x.name === n)?.value
    expect(field('Version')).toBe('v1.0.2')
    expect(field('Asset')).toBe('`1158375`')
    expect(field('Upload path')).toBe('Portal API (key)')
    expect(field('Zip')).toBe('62.3 MB')
    expect(field('Upload time')).toBe('40 s')
    expect(field('Escrow time')).toBe('1 min 15 s')

    // The bot takes everything after the FIRST blank line as the notes.
    const gap = embed.description.indexOf('\n\n')
    expect(embed.description.slice(gap + 2)).toBe('[/] fix bulb corona')
    expect(embed.description.slice(0, gap)).not.toContain('\n')
  })

  it('every stage status is a single paragraph', () => {
    for (const stage of ['uploading', 'escrow', 'live', 'not-live'] as const)
      expect(
        card.statusLine(stage, { ...facts(), timeoutSeconds: 3600 })
      ).not.toContain('\n')
  })
})

describe('ReleaseCard', () => {
  it('edits the card it was given instead of posting a new one', async () => {
    const c = new card.ReleaseCard(WEBHOOK, '555', '', facts())
    await c.uploading(1000)
    await c.escrow(12)

    expect(axiosMock.post).not.toHaveBeenCalled()
    const calls = axiosMock.patch.mock.calls as unknown as Call[]
    expect(calls).toHaveLength(2)
    expect(calls[0][0]).toBe(`${WEBHOOK}/messages/555?with_components=true`)
    const embed = (calls[1][1].embeds as Embed[])[0]
    expect(embed.description.startsWith('⏳ Uploaded in 12 s.')).toBe(true)
  })

  it('posts the card when there is none, then edits that one', async () => {
    const c = new card.ReleaseCard(WEBHOOK, undefined, '', facts())
    await c.uploading(1000)
    await c.escrow(5)

    expect(axiosMock.post).toHaveBeenCalledTimes(1)
    expect((axiosMock.post.mock.calls[0] as unknown as Call)[0]).toBe(
      card.executeUrl(WEBHOOK)
    )
    expect(c.id).toBe('777')
    expect((axiosMock.patch.mock.calls[0] as unknown as Call)[0]).toContain(
      '/messages/777'
    )
  })

  it('posts a fresh card when the old one is gone (404)', async () => {
    axiosMock.patch.mockRejectedValueOnce(axiosError(404) as never)
    const c = new card.ReleaseCard(WEBHOOK, '555', '', facts())
    await c.uploading(1000)

    expect(axiosMock.post).toHaveBeenCalledTimes(1)
    expect(c.id).toBe('777')
    expect(coreMock.warning).toHaveBeenCalled()
  })

  it('never fails the release when Discord is down', async () => {
    axiosMock.patch.mockRejectedValue(axiosError(500) as never)
    const c = new card.ReleaseCard(WEBHOOK, '555', '', facts())
    await expect(c.uploading(1000)).resolves.toBeUndefined()
    expect(coreMock.warning).toHaveBeenCalledWith(
      expect.stringContaining('non-fatal')
    )
  })

  it('a quick go-live only edits the card: changelog button first', async () => {
    axiosMock.get.mockResolvedValue({
      data: { application_id: '99' }
    } as never)
    const c = new card.ReleaseCard(WEBHOOK, '555', '<@&42>', facts())
    await c.finish(true, 90, 3600)

    expect(axiosMock.post).not.toHaveBeenCalled()
    const body = (axiosMock.patch.mock.calls[0] as unknown as Call)[1]
    const row = (body.components as Row[])[0]
    // The bot looks for its button at components[0].components[0].
    expect(row.components[0].custom_id).toBe('changelog:post')
    expect(row.components.map(b => b.label)).toEqual([
      'Post to #changelog',
      'Release notes',
      'View run'
    ])
  })

  it('a late go-live also posts a new message, without a ping', async () => {
    const c = new card.ReleaseCard(WEBHOOK, '555', '<@&42>', facts())
    await c.finish(true, 23 * 60, 3600)

    expect(axiosMock.post).toHaveBeenCalledTimes(1)
    const body = (axiosMock.post.mock.calls[0] as unknown as Call)[1]
    expect(body.content).toContain('is live now')
    expect(body.content).not.toContain('<@&42>')
    expect(body.allowed_mentions).toEqual({ parse: [] })
  })

  it('not live in time: card turns amber and a pinging message follows', async () => {
    const c = new card.ReleaseCard(WEBHOOK, '555', 'role:42', facts())
    await c.finish(false, 3600, 3600)

    const embed = (
      (axiosMock.patch.mock.calls[0] as unknown as Call)[1].embeds as Embed[]
    )[0]
    expect(embed.fields[0].value).toBe('⚠️ Not live yet')
    expect(embed.description).toContain('not live after 1 h 00 min')
    const body = (axiosMock.post.mock.calls[0] as unknown as Call)[1]
    expect(String(body.content).startsWith('<@&42> ')).toBe(true)
    expect(body.allowed_mentions).toEqual({ roles: ['42'] })
  })

  it('drops only the changelog button when Discord refuses it (400)', async () => {
    axiosMock.get.mockResolvedValue({
      data: { application_id: '99' }
    } as never)
    axiosMock.patch.mockRejectedValueOnce(axiosError(400) as never)
    const c = new card.ReleaseCard(WEBHOOK, '555', '', facts())
    await c.finish(true, 30, 3600)

    expect(axiosMock.patch).toHaveBeenCalledTimes(2)
    const retry = (axiosMock.patch.mock.calls[1] as unknown as Call)[1]
    const labels = (retry.components as Row[])[0].components.map(b => b.label)
    expect(labels).toEqual(['Release notes', 'View run'])
  })

  it('refreshes the escrow card at most every five minutes', async () => {
    const c = new card.ReleaseCard(WEBHOOK, '555', '', facts())
    await c.escrow(10)
    await c.tick(15)
    await c.tick(30)
    expect(axiosMock.patch).toHaveBeenCalledTimes(1)

    const now = Date.now()
    const spy = jest
      .spyOn(Date, 'now')
      .mockReturnValue(now + card.TICK_SECONDS * 1000 + 1)
    await c.tick(card.TICK_SECONDS)
    spy.mockRestore()
    expect(axiosMock.patch).toHaveBeenCalledTimes(2)
  })
})
