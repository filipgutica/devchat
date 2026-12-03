// The recording of `pnpm demo:hub` (hub plan §5.2, with the reply on Send work's item): the real devchat
// UI through `tailscale serve`, in a phone-size page (390×844, touch, a phone's user agent) with video:
// Todos, Send work, then a reply on its item. Chromium by default: WebKit needs system libraries that
// only sudo installs on this host, so `--browser webkit` is for a host that has them.
import { renameSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, devices, webkit, type Locator, type Page, type Response } from '@playwright/test'
import type { Log } from './hub-run.ts'

export type RecordPlan = {
  /** The devchat origin through `tailscale serve`. */
  url: string
  out: string
  browser: 'chromium' | 'webkit'
  log: Log
  /** Each seeded machine's todo, to show its origin line in Todos. */
  todos: readonly { machine: string; repo: string; text: string }[]
  /**
   * Send work: to a machine other than the host, in one of its repos, picked by its T3 project. Once
   * the thread's report is back, `reply` answers the question it ends with, on the same item.
   */
  launch?: { machine: string; repo: string; projectId: string; model: string; text: string; reply: string } | undefined
  /** How long each wait on the host may take, in ms. */
  waits?: { delivered?: number; answered?: number; started?: number; reported?: number }
}

/** What the recording did: the UI writes' rids and times, how far each step got, and why one stopped. */
export type RecordResult = {
  video: string | null
  reply?: { rid: string; sentAt: string; delivered: boolean; answered: boolean }
  launch?: { rid: string; sentAt: string; started: boolean; reported: boolean }
  problems: string[]
}

const minute = 60_000

/** Waits until `locator` shows text matching `pattern`, reloading the page between looks: the page reads the board on load. */
async function untilText(page: Page, locator: () => Locator, pattern: RegExp, timeout: number) {
  const until = Date.now() + timeout
  for (;;) {
    const found = await locator().filter({ hasText: pattern }).first().waitFor({ timeout: Math.min(10_000, Math.max(1, until - Date.now())) }).then(() => true, () => false)
    if (found) return true
    if (Date.now() >= until) return false
    await page.reload()
  }
}

/** The rid the UI route answered for the write `act` makes. */
async function writeRid(page: Page, act: () => Promise<void>) {
  const answered = page.waitForResponse((response: Response) => new URL(response.url()).pathname === '/api/ui/posts' && response.request().method() === 'POST')
  await act()
  const response = await answered
  const body = await response.json() as { rid?: unknown }
  if (!response.ok() || typeof body.rid !== 'string') throw new Error(`the UI write answered HTTP ${response.status()}`)
  return body.rid
}

export async function recordDemo({ url, out, browser, log, todos, launch, waits = {} }: RecordPlan): Promise<RecordResult> {
  const result: RecordResult = { video: null, problems: [] }
  // Its own handlers off: a Ctrl+C reaches the run's handler, which revokes the token first.
  const launched = await (browser === 'webkit' ? webkit : chromium).launch({ handleSIGINT: false, handleSIGTERM: false })
  const phone = devices['iPhone 13']
  const context = await launched.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, hasTouch: true, userAgent: phone?.userAgent ?? '',
    // Chromium emulates a phone's layout viewport; WebKit on Linux does not take isMobile.
    isMobile: browser === 'chromium',
    recordVideo: { dir: out, size: { width: 390, height: 844 } },
  })
  const page = await context.newPage()
  const go = (hash: string) => page.goto(`${url}/${hash}`)
  const step = async (name: string, run: () => Promise<void>) => {
    log.step(`record: ${name}`)
    try {
      await run()
    } catch (error) {
      result.problems.push(`${name}: ${error instanceof Error ? error.message.split('\n')[0] : 'failed'}`)
      log.step(`record: stopped: ${result.problems.at(-1)}`)
    }
  }
  try {
    await step('1. Todos with origin lines', async () => {
      for (const { machine, repo, text } of todos) {
        await go(`#/repo/${repo}?tab=todos`)
        const row = page.locator('li', { hasText: text }).first()
        await row.waitFor({ timeout: 20_000 })
        log.step(`record: ${machine} todo origin: ${(await row.locator('.row-origin').textContent())?.trim() ?? 'none'}`)
        await page.waitForTimeout(2500)
      }
      await go('#/global?tab=todos')
      await page.waitForTimeout(1500)
      const old = page.locator('.row-origin', { hasText: 'Origin not recorded' })
      log.step(`record: rows reading "Origin not recorded" in #global: ${await old.count()}`)
      if (await old.count() > 0) await old.first().scrollIntoViewIfNeeded()
      await page.waitForTimeout(2500)
    })
    if (launch) {
      await step(`2. Send work to ${launch.machine}`, async () => {
        await go(`#/repo/${launch.repo}?tab=messages`)
        // The phone's bottom bar, where a phone opens Send work; Messages' foot has a second button.
        const open = page.getByRole('navigation', { name: 'Switch view' }).getByRole('button', { name: 'Send work' })
        await open.click({ timeout: 20_000 })
        const sheet = page.getByRole('dialog', { name: 'Send work' })
        await sheet.getByRole('radio', { name: new RegExp(`^${escape(launch.machine)}\\b`) }).check()
        // By the option's value, the project ID: its label adds T3's title when that says more than the repo.
        await sheet.getByRole('combobox', { name: 'Repo' }).selectOption({ value: launch.projectId })
        await sheet.getByRole('radio', { name: launch.model.startsWith('codex/') ? /Codex/ : /Claude Code/ }).check()
        await sheet.getByRole('textbox', { name: 'Task' }).fill(launch.text)
        await page.waitForTimeout(1500)
        const sentAt = new Date().toISOString()
        const rid = await writeRid(page, () => sheet.getByRole('button', { name: 'Start thread' }).click())
        result.launch = { rid, sentAt, started: false, reported: false }
        const root = () => page.getByRole('list', { name: 'Thread root' })
        await go(`#/repo/${launch.repo}?tab=work&thread=${rid}`)
        // A thread that answered before the page looked reads Answered, with no Started line first.
        const started = await untilText(page, () => root().locator('.delivery'), /^(?:Started|Answered)/, waits.started ?? 3 * minute)
        // The root reads as written by its origin: machine, harness, and thread.
        const origin = await root().locator('.author').first().textContent().catch(() => null)
        log.step(`record: launch ${rid} ${started ? 'started' : 'did not start in time'}; origin: ${origin?.trim() ?? 'none'}`)
        // Answered: the thread's report, which ends with its question, is mirrored back under the item.
        const reported = started && await untilText(page, () => root().locator('.delivery'), /^Answered/, waits.reported ?? 10 * minute)
        if (reported) await page.getByRole('list', { name: 'Replies' }).locator('li.msg').last().scrollIntoViewIfNeeded()
        await page.waitForTimeout(3000)
        result.launch = { rid, sentAt, started, reported }
        if (!reported) throw new Error(started ? 'the thread did not report back in time' : 'the thread did not start in time')
      })
    }
    if (launch && result.launch?.reported) {
      await step(`3. Reply on ${launch.machine}'s report`, async () => {
        // The launch's item is still open: the reply goes to the thread Send work started.
        const box = page.getByRole('textbox', { name: /^(Answer|Reply)/ }).first()
        await box.fill(launch.reply)
        const sentAt = new Date().toISOString()
        const rid = await writeRid(page, () => box.press('Enter'))
        // Kept at once: the demo resolves and the proof reads it even if a wait below fails.
        result.reply = { rid, sentAt, delivered: false, answered: false }
        const line = () => page.getByRole('list', { name: 'Replies' }).locator('li.msg', { hasText: launch.reply }).locator('.delivery')
        // `Delivered to <title> on <machine>`; once the thread's turn is watched, `Delivered · …` or `Answered`.
        const delivered = await untilText(page, line, /^Delivered|^Answered/, waits.delivered ?? 3 * minute)
        log.step(`record: reply ${rid} ${delivered ? `reads ${(await line().first().textContent())?.trim()}` : 'was not delivered in time'}`)
        const answered = delivered && await untilText(page, line, /^Answered/, waits.answered ?? 5 * minute)
        if (answered) await page.getByRole('list', { name: 'Replies' }).locator('li.msg').last().scrollIntoViewIfNeeded()
        await page.waitForTimeout(3000)
        result.reply = { rid, sentAt, delivered, answered }
        if (!answered) throw new Error(delivered ? 'the thread did not answer in time' : 'the reply was not delivered in time')
      })
    }
  } catch (error) {
    // A step log that stops taking lines, even in a step's own catch, must not lose the rids kept so far.
    result.problems.push(`the recording stopped: ${error instanceof Error ? error.message.split('\n')[0] : 'failed'}`)
  } finally {
    // Never throws: a browser that fails to close or save the video must not lose the writes' rids.
    const video = page.video()
    try {
      await context.close()
      await launched.close()
      if (video) {
        const file = join(out, 'hub-demo.webm')
        renameSync(await video.path(), file)
        result.video = file
      }
    } catch (error) {
      result.problems.push(`closing the browser: ${error instanceof Error ? error.message.split('\n')[0] : 'failed'}`)
    }
  }
  return result
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
