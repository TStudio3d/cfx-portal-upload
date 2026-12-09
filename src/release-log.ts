import * as core from '@actions/core'
import axios from 'axios'

/**
 * The release log: a NEW Discord message for every step of a release, so the
 * channel reads as a chronological flow and every step notifies.
 *
 * The shared release workflow posts "📦 published" when the release starts.
 * This action adds, in order:
 *   ⬆️ uploading   (path and zip size)
 *   ⏳ uploaded    (upload time; waiting for escrow)
 *   🟢 live        (the full go-live card, with the "Post to #changelog" button)
 *   or ⚠️ not live when the escrow wait runs out (mentions discordPing)
 * The workflow posts 💥 with the reason when a step fails.
 *
 * Nothing is edited: an edit notifies nobody and hides what happened when.
 *
 * The live message keeps the shape the service bot's "Post to #changelog"
 * button reads (tstudio-bot-dc-service-bot, components/changelogButtonHandler.js):
 * title "<repo> v<version>", footer "<owner>/<repo>", fields named "Version"
 * and "Asset", and a description of "<status>\n\n<notes>". The status is
 * therefore always ONE paragraph, and the changelog button is the first
 * component of the first row, which is where the bot looks for it.
 *
 * Everything here is best effort: Discord being down or misconfigured is
 * logged as a warning and never fails a release.
 */

export type Step = 'uploading' | 'escrow' | 'live' | 'not-live'

export interface ReleaseFacts {
  /** owner/name */
  repo: string
  version: string
  assetId: string
  /** release notes; the changelog customers read */
  notes: string
  path: 'api' | 'cookie'
  zipBytes?: number
  uploadSeconds?: number
  escrowSeconds?: number
  /** the escrow wait budget, quoted on the ⚠️ message */
  timeoutSeconds?: number
  releaseUrl?: string
  runUrl?: string
}

const COLOR: Record<Step, number> = {
  uploading: 0x5865f2,
  escrow: 0xfee75c,
  live: 0x57f287,
  'not-live': 0xf0b232
}

const LABEL: Record<Step, string> = {
  uploading: '⬆️ Uploading',
  escrow: '⏳ In escrow',
  live: '🟢 Live',
  'not-live': '⚠️ Not live yet'
}

const PATH_LABEL = { api: 'Portal API (key)', cookie: 'Forum login (cookie)' }

/**
 * Bytes as Discord readers think of them: "62.3 MB".
 * @param bytes
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '?'
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

/**
 * Seconds as "48 s", "3 min 12 s" or "1 h 02 min".
 * @param seconds
 */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  if (s < 60) return `${s} s`
  if (s < 3600) {
    const rest = s % 60
    return rest ? `${Math.floor(s / 60)} min ${rest} s` : `${s / 60} min`
  }
  const m = Math.floor((s % 3600) / 60)
  return `${Math.floor(s / 3600)} h ${String(m).padStart(2, '0')} min`
}

function repoName(facts: ReleaseFacts): string {
  return facts.repo.split('/').pop() || `asset ${facts.assetId}`
}

/**
 * One sentence per step, never a blank line in it (the bot takes everything
 * after the first blank line of the live message as the release notes).
 * @param step
 * @param facts
 */
export function statusLine(step: Step, facts: ReleaseFacts): string {
  switch (step) {
    case 'uploading': {
      const size =
        facts.zipBytes !== undefined ? `${formatBytes(facts.zipBytes)} ` : ''
      return `⬆️ Uploading ${size}to the Cfx.re portal through the ${PATH_LABEL[facts.path]}.`
    }
    case 'escrow': {
      const took =
        facts.uploadSeconds !== undefined
          ? ` in ${formatDuration(facts.uploadSeconds)}`
          : ''
      return `⏳ Uploaded${took}. The portal is processing and escrowing it now.`
    }
    case 'live':
      return facts.escrowSeconds !== undefined
        ? `🟢 Live on the Cfx.re portal. Escrow took ${formatDuration(facts.escrowSeconds)}.`
        : '🟢 Live on the Cfx.re portal.'
    case 'not-live': {
      const budget =
        facts.timeoutSeconds !== undefined
          ? formatDuration(facts.timeoutSeconds)
          : 'the wait'
      return (
        `⚠️ Uploaded, but still not live after ${budget}: the portal has it in escrow. ` +
        `Nothing more will be posted for this release. Check the version on portal.cfx.re before re-running anything.`
      )
    }
  }
}

/**
 * The embed for a step. The progress steps are compact; the release notes
 * appear on the final message only, where the changelog button reads them.
 * @param step
 * @param facts
 */
export function buildEmbed(
  step: Step,
  facts: ReleaseFacts
): Record<string, unknown> {
  const final = step === 'live' || step === 'not-live'
  const notes = final ? (facts.notes ?? '').trim() : ''
  let description = notes
    ? `${statusLine(step, facts)}\n\n${notes}`
    : statusLine(step, facts)
  if (description.length > 4000)
    description = `${description.slice(0, 4000)}\n…`

  const fields: { name: string; value: string; inline: boolean }[] = [
    { name: 'Status', value: LABEL[step], inline: true },
    { name: 'Version', value: `v${facts.version}`, inline: true },
    { name: 'Asset', value: `\`${facts.assetId}\``, inline: true }
  ]
  if (final) {
    fields.push({
      name: 'Upload path',
      value: PATH_LABEL[facts.path],
      inline: true
    })
    if (facts.zipBytes !== undefined)
      fields.push({
        name: 'Zip',
        value: formatBytes(facts.zipBytes),
        inline: true
      })
    if (facts.uploadSeconds !== undefined)
      fields.push({
        name: 'Upload time',
        value: formatDuration(facts.uploadSeconds),
        inline: true
      })
    if (facts.escrowSeconds !== undefined)
      fields.push({
        name: 'Escrow time',
        value: formatDuration(facts.escrowSeconds),
        inline: true
      })
  }

  const embed: Record<string, unknown> = {
    title: `${repoName(facts)} v${facts.version}`.slice(0, 256),
    description,
    color: COLOR[step],
    fields,
    footer: { text: facts.repo || `asset ${facts.assetId}` },
    timestamp: new Date().toISOString()
  }
  if (facts.releaseUrl) embed.url = facts.releaseUrl
  return embed
}

/**
 * The link buttons: release notes and the run.
 * @param facts
 */
export function linkButtons(facts: ReleaseFacts): Record<string, unknown>[] {
  const buttons: Record<string, unknown>[] = []
  if (facts.releaseUrl)
    buttons.push({
      type: 2,
      style: 5,
      label: 'Release notes',
      url: facts.releaseUrl
    })
  if (facts.runUrl)
    buttons.push({ type: 2, style: 5, label: 'View run', url: facts.runUrl })
  return buttons
}

/**
 * A ping in any of the forms people paste: "<@&123>" or "role:123" for a role,
 * "<@123>" or "user:123" for a person, "@here", "@everyone". Anything else is
 * not a ping. allowed_mentions is spelled out so a webhook can mention exactly
 * that and nothing else.
 * @param raw
 */
export function parsePing(
  raw: string
): { mention: string; allowed: Record<string, unknown> } | undefined {
  const text = (raw ?? '').trim()
  if (!text) return undefined
  let m = /^(?:<@&(\d+)>|role:(\d+))$/i.exec(text)
  if (m) {
    const id = m[1] || m[2]
    return { mention: `<@&${id}>`, allowed: { roles: [id] } }
  }
  m = /^(?:<@!?(\d+)>|user:(\d+))$/i.exec(text)
  if (m) {
    const id = m[1] || m[2]
    return { mention: `<@${id}>`, allowed: { users: [id] } }
  }
  if (/^@(here|everyone)$/i.test(text))
    return { mention: text.toLowerCase(), allowed: { parse: ['everyone'] } }
  return undefined
}

/**
 * Where to POST a message: with_components=true keeps link buttons on a
 * webhook nobody owns. Keeps any query the webhook URL already has
 * (thread_id).
 * @param webhook
 */
export function executeUrl(webhook: string): string {
  const [base, query] = webhook.split('?', 2)
  const params = new URLSearchParams(query ?? '')
  params.set('wait', 'true')
  params.set('with_components', 'true')
  return `${base}?${params.toString()}`
}

/**
 * The "Post to #changelog" button, when the webhook belongs to the service bot.
 *
 * Discord delivers a custom_id button's clicks to the application that owns the
 * webhook, and refuses such a button on a webhook nobody owns. GET on the
 * webhook URL answers with the webhook object; `application_id` is set only for
 * the owned kind. Any doubt means no button, never a failed message.
 * @param webhook
 */
export async function changelogButton(
  webhook: string
): Promise<Record<string, unknown> | undefined> {
  try {
    const { data } = await axios.get<{ application_id?: string | null }>(
      webhook,
      { timeout: 10_000 }
    )
    if (!data || !data.application_id) {
      core.info(
        'Discord webhook is not application-owned; the live message will have no changelog button.'
      )
      return undefined
    }
    return {
      type: 2,
      style: 1,
      label: 'Post to #changelog',
      custom_id: 'changelog:post',
      emoji: { name: '📣' }
    }
  } catch (error) {
    core.info(
      `Could not inspect the Discord webhook (${error instanceof Error ? error.message : String(error)}); no changelog button.`
    )
    return undefined
  }
}

export class ReleaseLog {
  constructor(
    private readonly webhook: string,
    private readonly ping: string,
    readonly facts: ReleaseFacts
  ) {}

  async uploading(zipBytes: number): Promise<void> {
    this.facts.zipBytes = zipBytes
    await this.post('uploading')
  }

  async uploaded(uploadSeconds: number): Promise<void> {
    this.facts.uploadSeconds = uploadSeconds
    await this.post('escrow')
  }

  /**
   * The last message: 🟢 live (with the changelog button), or ⚠️ still in
   * escrow when the wait ran out, which mentions the ping.
   * @param live
   * @param escrowSeconds
   * @param timeoutSeconds
   */
  async finish(
    live: boolean,
    escrowSeconds: number,
    timeoutSeconds: number
  ): Promise<void> {
    if (live) {
      this.facts.escrowSeconds = escrowSeconds
      await this.post('live', await changelogButton(this.webhook))
    } else {
      this.facts.timeoutSeconds = timeoutSeconds
      await this.post('not-live', undefined, true)
    }
  }

  /**
   * Posts one step as a new message.
   * @param step
   * @param leading a button to put first on the first row (the changelog one)
   * @param withPing whether to mention the configured ping
   */
  private async post(
    step: Step,
    leading?: Record<string, unknown>,
    withPing = false
  ): Promise<void> {
    if (!this.webhook) return
    const ping = withPing ? parsePing(this.ping) : undefined
    if (withPing && this.ping && !ping)
      core.warning(
        `discordPing "${this.ping}" is not a mention I understand (use <@&roleId>, <@userId>, role:ID, user:ID or @here); posting without it.`
      )
    const embed = buildEmbed(step, this.facts)
    const body = (withLeading: boolean): Record<string, unknown> => {
      const buttons = [
        ...(withLeading && leading ? [leading] : []),
        ...linkButtons(this.facts)
      ]
      return {
        username: 'Cfx Portal',
        ...(ping ? { content: ping.mention } : {}),
        allowed_mentions: ping ? ping.allowed : { parse: [] },
        embeds: [embed],
        components: buttons.length ? [{ type: 1, components: buttons }] : []
      }
    }

    try {
      try {
        await axios.post(executeUrl(this.webhook), body(true))
      } catch (error) {
        // Discord refuses an action button with 400 on a webhook it cannot
        // deliver clicks for. The message matters more than the button.
        if (
          !leading ||
          !axios.isAxiosError(error) ||
          error.response?.status !== 400
        )
          throw error
        core.warning(
          'Discord refused the changelog button (400); posting the message without it.'
        )
        await axios.post(executeUrl(this.webhook), body(false))
      }
      core.info(`Discord: posted "${LABEL[step]}".`)
    } catch (error) {
      core.warning(
        `Discord message skipped (non-fatal): ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }
}

/**
 * The release log for this run, or nothing when no webhook is configured.
 * @param facts what the messages show
 */
export function releaseLogFromInputs(
  facts: Omit<ReleaseFacts, 'repo' | 'releaseUrl' | 'runUrl'>
): ReleaseLog | undefined {
  const webhook = core.getInput('discordWebhook').trim()
  if (!webhook) return undefined
  const repo = process.env.GITHUB_REPOSITORY || ''
  const server = process.env.GITHUB_SERVER_URL || 'https://github.com'
  const tag = process.env.GITHUB_REF_NAME || ''
  const runId = process.env.GITHUB_RUN_ID || ''
  return new ReleaseLog(webhook, core.getInput('discordPing').trim(), {
    ...facts,
    repo,
    releaseUrl:
      repo && tag ? `${server}/${repo}/releases/tag/${tag}` : undefined,
    runUrl:
      repo && runId ? `${server}/${repo}/actions/runs/${runId}` : undefined
  })
}
