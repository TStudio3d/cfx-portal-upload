import * as core from '@actions/core'
import axios from 'axios'

/**
 * The release card: ONE Discord message per release that edits itself as the
 * release moves on, instead of a new message for every stage.
 *
 * The shared release workflow posts the card when the release is published and
 * hands its message id to this action (`discordMessageId`). From here the card
 * goes ⬆️ uploading → ⏳ escrow → 🟢 live, or ⚠️ not live in time. Without a
 * message id the first update posts the card instead, so a caller that knows
 * nothing about cards still gets one message.
 *
 * Discord does not notify anyone about an edit. So the moments that need a
 * human get a short NEW message as well: a go-live that came late, and a
 * version that is still not live when the wait ends (that one pings).
 *
 * The live card keeps the shape the service bot's "Post to #changelog" button
 * reads (tstudio-bot-dc-service-bot, components/changelogButtonHandler.js):
 * title "<repo> v<version>", footer "<owner>/<repo>", fields named "Version"
 * and "Asset", and a description of "<status>\n\n<notes>". The status is
 * therefore always ONE paragraph, and the changelog button is the first
 * component of the first row, which is where the bot looks for it.
 *
 * Everything here is best effort: Discord being down or misconfigured is
 * logged as a warning and never fails a release.
 */

export type CardStage = 'uploading' | 'escrow' | 'live' | 'not-live'

export interface CardFacts {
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
  /** escrow wait so far, for the ⏳ card */
  waitedSeconds?: number
  /** the wait budget, quoted on the ⚠️ card */
  timeoutSeconds?: number
  releaseUrl?: string
  runUrl?: string
}

/** A go-live slower than this gets its own message, since an edit is silent. */
export const LATE_SECONDS = 15 * 60
/** How often the ⏳ card is refreshed while escrow runs. */
export const TICK_SECONDS = 5 * 60

const COLOR: Record<CardStage, number> = {
  uploading: 0x5865f2,
  escrow: 0xfee75c,
  live: 0x57f287,
  'not-live': 0xf0b232
}

const LABEL: Record<CardStage, string> = {
  uploading: '⬆️ Uploading',
  escrow: '⏳ Escrow',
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

function repoName(facts: CardFacts): string {
  return facts.repo.split('/').pop() || `asset ${facts.assetId}`
}

/**
 * The card's status: one sentence, never a blank line in it (the bot takes
 * everything after the first blank line as the release notes).
 * @param stage
 * @param facts
 */
export function statusLine(stage: CardStage, facts: CardFacts): string {
  const size = facts.zipBytes !== undefined ? formatBytes(facts.zipBytes) : ''
  switch (stage) {
    case 'uploading':
      return `⬆️ Uploading ${size ? `${size} ` : ''}to the Cfx.re portal through the ${PATH_LABEL[facts.path]}.`
    case 'escrow': {
      const took =
        facts.uploadSeconds !== undefined
          ? ` in ${formatDuration(facts.uploadSeconds)}`
          : ''
      const waited = facts.waitedSeconds
        ? ` Waiting for escrow for ${formatDuration(facts.waitedSeconds)} so far.`
        : ' Waiting for the portal to clear escrow.'
      return `⏳ Uploaded${took}.${waited}`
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
        `⚠️ Uploaded, but not live after ${budget}. The portal still has it in escrow; ` +
        `this card will not change again. Check the version on portal.cfx.re before re-running anything.`
      )
    }
  }
}

/**
 * The card's embed for a stage.
 * @param stage
 * @param facts
 */
export function buildEmbed(
  stage: CardStage,
  facts: CardFacts
): Record<string, unknown> {
  const notes = (facts.notes ?? '').trim()
  let description = notes
    ? `${statusLine(stage, facts)}\n\n${notes}`
    : statusLine(stage, facts)
  if (description.length > 4000)
    description = `${description.slice(0, 4000)}\n…`

  const fields: { name: string; value: string; inline: boolean }[] = [
    { name: 'Status', value: LABEL[stage], inline: true },
    { name: 'Version', value: `v${facts.version}`, inline: true },
    { name: 'Asset', value: `\`${facts.assetId}\``, inline: true },
    { name: 'Upload path', value: PATH_LABEL[facts.path], inline: true }
  ]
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

  const embed: Record<string, unknown> = {
    title: `${repoName(facts)} v${facts.version}`.slice(0, 256),
    description,
    color: COLOR[stage],
    fields,
    footer: { text: facts.repo || `asset ${facts.assetId}` },
    timestamp: new Date().toISOString()
  }
  if (facts.releaseUrl) embed.url = facts.releaseUrl
  return embed
}

/**
 * The link buttons every stage carries: release notes and the run.
 * @param facts
 */
export function linkButtons(facts: CardFacts): Record<string, unknown>[] {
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

function withQuery(url: string, extra: Record<string, string>): string {
  const [base, query] = url.split('?', 2)
  const params = new URLSearchParams(query ?? '')
  for (const [k, v] of Object.entries(extra)) params.set(k, v)
  return `${base}?${params.toString()}`
}

/**
 * Where to POST a new message: wait=true returns it (we need its id), and
 * with_components=true keeps link buttons on a webhook nobody owns.
 * @param webhook
 */
export function executeUrl(webhook: string): string {
  return withQuery(webhook, { wait: 'true', with_components: 'true' })
}

/**
 * Where to PATCH an existing message of this webhook.
 * @param webhook
 * @param messageId
 */
export function messageUrl(webhook: string, messageId: string): string {
  const [base, query] = webhook.split('?', 2)
  const url = `${base.replace(/\/+$/, '')}/messages/${messageId}`
  return withQuery(query ? `${url}?${query}` : url, { with_components: 'true' })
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
        'Discord webhook is not application-owned; the live card will have no changelog button.'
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

export class ReleaseCard {
  private lastShown = 0

  constructor(
    private readonly webhook: string,
    private messageId: string | undefined,
    private readonly ping: string,
    readonly facts: CardFacts
  ) {}

  get id(): string | undefined {
    return this.messageId
  }

  async uploading(zipBytes: number): Promise<void> {
    this.facts.zipBytes = zipBytes
    await this.show('uploading')
  }

  async escrow(uploadSeconds: number): Promise<void> {
    this.facts.uploadSeconds = uploadSeconds
    this.facts.waitedSeconds = undefined
    await this.show('escrow')
  }

  /**
   * Called on every escrow poll; refreshes the card at most every TICK_SECONDS
   * so a long wait shows it is still alive without hammering Discord.
   * @param waitedSeconds
   */
  async tick(waitedSeconds: number): Promise<void> {
    if (Date.now() - this.lastShown < TICK_SECONDS * 1000) return
    this.facts.waitedSeconds = waitedSeconds
    await this.show('escrow')
  }

  /**
   * The last word: 🟢 live, or ⚠️ still in escrow when the wait ran out.
   * @param live
   * @param escrowSeconds
   * @param timeoutSeconds
   */
  async finish(
    live: boolean,
    escrowSeconds: number,
    timeoutSeconds: number
  ): Promise<void> {
    const name = repoName(this.facts)
    this.facts.waitedSeconds = undefined
    if (live) {
      this.facts.escrowSeconds = escrowSeconds
      await this.show('live', await changelogButton(this.webhook))
      if (escrowSeconds > LATE_SECONDS)
        await this.say(
          `🟢 **${name} v${this.facts.version}** is live now. Escrow took ${formatDuration(escrowSeconds)}, so the card above was updated late.`,
          false
        )
    } else {
      this.facts.timeoutSeconds = timeoutSeconds
      await this.show('not-live')
      await this.say(
        `⚠️ **${name} v${this.facts.version}** is uploaded but still not live after ${formatDuration(timeoutSeconds)}. Check it on portal.cfx.re before re-running anything.`,
        true
      )
    }
  }

  /**
   * A new, short message: the only way Discord notifies anyone.
   * @param text
   * @param withPing whether to put the configured mention in front
   */
  async say(text: string, withPing: boolean): Promise<void> {
    if (!this.webhook) return
    try {
      const ping = withPing ? parsePing(this.ping) : undefined
      if (withPing && this.ping && !ping)
        core.warning(
          `discordPing "${this.ping}" is not a mention I understand (use <@&roleId>, <@userId>, role:ID, user:ID or @here); sending without it.`
        )
      const linkRow = linkButtons(this.facts)
      await axios.post(executeUrl(this.webhook), {
        content: ping ? `${ping.mention} ${text}` : text,
        allowed_mentions: ping ? ping.allowed : { parse: [] },
        ...(linkRow.length
          ? { components: [{ type: 1, components: linkRow }] }
          : {})
      })
    } catch (error) {
      core.warning(
        `Discord follow-up skipped (non-fatal): ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }

  /**
   * Edits the card, or posts it if there is none yet (or it was deleted).
   * @param stage
   * @param leading a button to put first on the first row (the changelog one)
   */
  private async show(
    stage: CardStage,
    leading?: Record<string, unknown>
  ): Promise<void> {
    if (!this.webhook) return
    this.lastShown = Date.now()
    const embed = buildEmbed(stage, this.facts)
    const row = [...(leading ? [leading] : []), ...linkButtons(this.facts)]
    const body = (withLeading: boolean): Record<string, unknown> => {
      const buttons = withLeading ? row : linkButtons(this.facts)
      return {
        embeds: [embed],
        components: buttons.length ? [{ type: 1, components: buttons }] : []
      }
    }

    const send = async (withLeading: boolean): Promise<void> => {
      if (this.messageId) {
        try {
          await axios.patch(
            messageUrl(this.webhook, this.messageId),
            body(withLeading)
          )
          return
        } catch (error) {
          // 404: the card was deleted, or the id belongs to another webhook.
          // Post a fresh one rather than go silent.
          if (!axios.isAxiosError(error) || error.response?.status !== 404)
            throw error
          core.warning(
            `Release card ${this.messageId} is gone (404); posting a new one.`
          )
          this.messageId = undefined
        }
      }
      const { data } = await axios.post<{ id?: string }>(
        executeUrl(this.webhook),
        body(withLeading)
      )
      if (data && data.id) this.messageId = String(data.id)
    }

    try {
      try {
        await send(true)
      } catch (error) {
        // Discord refuses an action button with 400 on a webhook it cannot
        // deliver clicks for. The card matters more than the button.
        if (
          !leading ||
          !axios.isAxiosError(error) ||
          error.response?.status !== 400
        )
          throw error
        core.warning(
          'Discord refused the changelog button (400); showing the card without it.'
        )
        await send(false)
      }
      core.info(`Discord: release card is now "${LABEL[stage]}".`)
    } catch (error) {
      core.warning(
        `Discord card update skipped (non-fatal): ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }
}

/**
 * The card for this run, or nothing when no webhook is configured.
 * @param facts what the card shows
 */
export function releaseCardFromInputs(
  facts: Omit<CardFacts, 'repo' | 'releaseUrl' | 'runUrl'>
): ReleaseCard | undefined {
  const webhook = core.getInput('discordWebhook').trim()
  if (!webhook) return undefined
  const repo = process.env.GITHUB_REPOSITORY || ''
  const server = process.env.GITHUB_SERVER_URL || 'https://github.com'
  const tag = process.env.GITHUB_REF_NAME || ''
  const runId = process.env.GITHUB_RUN_ID || ''
  return new ReleaseCard(
    webhook,
    core.getInput('discordMessageId').trim() || undefined,
    core.getInput('discordPing').trim(),
    {
      ...facts,
      repo,
      releaseUrl:
        repo && tag ? `${server}/${repo}/releases/tag/${tag}` : undefined,
      runUrl:
        repo && runId ? `${server}/${repo}/actions/runs/${runId}` : undefined
    }
  )
}
