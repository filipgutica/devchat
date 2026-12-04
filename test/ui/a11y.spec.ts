import AxeBuilder from '@axe-core/playwright'
import { expect, open, test } from './fixtures.ts'

// The seed's coordinator runs over an in-memory T3, so Messages shows its delivery lines.
test.use({ hostOptions: { t3: 'connected' } })

const screens = [
  { name: 'Needs you', hash: '#/needs-you', ready: 'You answered' },
  { name: 'answered disclosure', hash: '#/needs-you', ready: 'You answered' },
  { name: 'Todos', hash: '#/repo/example/devchat', ready: 'Write the release notes' },
  { name: 'Work', hash: '#/repo/example/devchat?tab=work', ready: 'devchat: build the web UI' },
  { name: 'Messages', hash: '#/repo/example/devchat?tab=messages', ready: 'Sent to the coordinator' },
  { name: 'a message thread', hash: '#/repo/example/devchat?tab=messages&thread=ui-00000000-0000-4000-8000-000000000005', ready: 'Started a thread' },
  // Send work's lines: a start whose answer was lost, and a reply whose thread is gone.
  { name: 'a Start uncertain work item', hash: '#/repo/example/devchat?tab=work&thread=ui-00000000-0000-4000-8000-000000000032', ready: 'Start uncertain' },
  { name: 'Start a new thread with this', hash: '#/repo/example/devchat?tab=work&thread=seed-work-33', ready: 'Start a new thread with this' },
  { name: 'resolved Work',hash: '#/repo/example/devchat?tab=work&resolved=1', ready: 'Add a local seed' },
  { name: 'the thread pane with Markdown', hash: '#/repo/example/devchat?tab=work&thread=seed-work-1', ready: 'Local board checks' },
  { name: 'search results', hash: '#/search?q=backup', ready: 'match “backup”' },
  { name: 'not found', hash: '#/repo/example', ready: 'This link doesn' },
  { name: 'navigation drawer', hash: '#/needs-you', ready: 'You answered' },
  // A reply from before this release under a root without env, and one under a root with no thread.
  { name: 'a reply not sent', hash: '#/global?tab=work&thread=seed-work-41', ready: 'Not sent: sent before devchat could deliver it' },
  { name: 'a reply with no thread', hash: '#/global?tab=work&thread=seed-work-42', ready: 'Use the old drive for now.' },
  // The thread pane's overflow menu, open, and the note Copy thread ID leaves.
  { name: 'thread actions', hash: '#/repo/example/devchat?tab=work&thread=seed-work-3', ready: 'Only for pull requests.' },
]

for (const colorScheme of ['light', 'dark'] as const) {
  test(`Axe finds no WCAG 2.2 A or AA violation, and nothing scrolls sideways, in ${colorScheme}`, async ({ page, host }) => {
    await host.seed()
    await page.emulateMedia({ colorScheme })
    for (const screen of screens) {
      for (const width of [390, 1280]) {
        if (screen.name === 'navigation drawer' && width > 800) continue
        await page.setViewportSize({ width, height: 844 })
        await open(page, host, screen.hash)
        await expect(page.getByText(screen.ready).first()).toBeVisible()
        if (screen.name === 'answered disclosure') {
          const collapsed = page.locator('.answered:not([open]) > summary')
          if (await collapsed.isVisible()) await collapsed.click()
          await expect(page.getByRole('list', { name: 'You answered' })).toBeVisible()
        }
        if (screen.name === 'the thread pane with Markdown') {
          const pane = page.locator('.thread-pane')
          // A long draft scrolls inside the editor and must still be reachable by keyboard.
          await pane.getByRole('textbox').fill('A **formatted** draft.\n'.repeat(14))
          if (width <= 800) await pane.getByRole('button', { name: 'Formatting', exact: true }).click()
        }
        if (screen.name === 'thread actions') {
          await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
          await page.getByRole('button', { name: 'Thread actions' }).click()
          await page.getByRole('menuitem', { name: 'Copy thread ID' }).click()
          await expect(page.getByText('Copied the thread ID')).toBeVisible()
          await page.getByRole('button', { name: 'Thread actions' }).click()
          await expect(page.getByRole('menuitem', { name: 'Copy thread ID' })).toBeVisible()
        }
        if (screen.name === 'navigation drawer') {
          await page.getByRole('button', { name: 'Channels', exact: true }).click()
          await expect(page.getByRole('dialog', { name: 'devchat' })).toBeVisible()
        }
        const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa']).analyze()
        expect(violations.map(({ id, nodes }) => `${screen.name} at ${width}px: ${id} ${nodes.map((node) => node.target.join(' ')).join(', ')}`)).toEqual([])
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${screen.name} at ${width}px`).toBe(true)
        if (screen.name === 'navigation drawer' || screen.name === 'thread actions') await page.keyboard.press('Escape')
      }
    }
  })
}

test('Axe finds no WCAG 2.2 A or AA violation in the empty Needs you, whose foot is the coordinator composer', async ({ page, host }) => {
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 })
    await open(page, host, '#/needs-you')
    await expect(page.getByRole('textbox', { name: 'Message the coordinator' })).toBeVisible()
    const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa']).analyze()
    expect(violations.map(({ id, nodes }) => `${width}px: ${id} ${nodes.map((node) => node.target.join(' ')).join(', ')}`)).toEqual([])
  }
})

test('The keyboard reaches every control in order, each with a visible focus ring', async ({ page, host }) => {
  await host.seed()
  await open(page, host, '#/repo/example/devchat?tab=work&thread=seed-work-1')
  await expect(page.getByText('Should the composer keep a draft').first()).toBeVisible()
  // The profiles desktop-claude and desktop-codex would both be "DC": each takes its last part's first two letters.
  const avatar = (author: string) => page.locator('.thread-pane li.msg', { has: page.locator('.author', { hasText: author }) }).locator('.avatar').first()
  await expect(avatar('desktop · Claude Code')).toHaveText('CL')
  await expect(avatar('desktop · Codex')).toHaveText('CO')
  await page.locator('body').focus()
  const reached: string[] = []
  for (let step = 0; step < 52; step++) {
    await page.keyboard.press('Tab')
    // CodeMirror reflects focus on its editor wrapper after handling the native event.
    const activeEditor = page.locator('.cm-editor:has(.cm-content:focus)')
    if (await activeEditor.count()) await expect(activeEditor).toHaveClass(/\bcm-focused\b/)
    const focused = await page.evaluate(() => {
      const element = document.activeElement as HTMLElement | null
      if (!element || element === document.body) return null
      const style = getComputedStyle(element)
      // Fields show focus by their accent edge and inset line (components.md); the composer draws it on
      // its box. Light fields have no shadow at rest, so a shadow there is the focus line.
      const field = element.matches('input, .cm-content') ? element.closest('.composer-box') ?? element : null
      // A stretched row link draws its ring on the row, so it outlines the whole target.
      const outlined = element.matches('.row-text') && element.parentElement ? getComputedStyle(element.parentElement) : style
      const ring = outlined.outlineStyle !== 'none' && parseFloat(outlined.outlineWidth) > 0
      const edge = field ? getComputedStyle(field).boxShadow.includes('inset') : false
      const label = 'labels' in element && element.labels instanceof NodeList ? element.labels[0] : element.closest('label')
      const name = element.getAttribute('aria-label') ?? label?.textContent?.trim() ?? element.textContent?.trim() ?? ''
      return { name: `${element.getAttribute('role') ?? element.tagName.toLowerCase()}:${name}`, visible: ring || edge }
    })
    if (!focused) continue
    expect(focused.visible, `${focused.name} shows focus`).toBe(true)
    reached.push(focused.name)
  }
  for (const control of ['a:Skip to content', 'input:Search todos and work', 'a:Needs you2', 'a:#global', 'a:#devchat', 'tab:Work', 'a:Show resolved',
    'textbox:New work item in #devchat', 'button:Send', 'button:Bold', 'button:Italic', 'button:Code', 'button:Code block', 'button:List', 'button:Link', 'separator:Resize thread panel', 'button:Resolve', 'button:Close thread', 'textbox:Answer desktop · Claude Code', 'region:Table', 'a:release notes']) {
    expect(reached.some((name) => name.startsWith(control)), `${control} in ${reached.join(' | ')}`).toBe(true)
  }
})

for (const colorScheme of ['light', 'dark'] as const) {
  test(`Tracker passes axe on phone and desktop in ${colorScheme}`, async ({ page, host }) => {
    await host.seedItems()
    await page.emulateMedia({ colorScheme })
    const project = '#/items/repo/example/project'
    const question = `${project}?thread=ui-10000000-0000-4000-8000-000000000006`
    const screens = [
      ['#/items', 'Use the oldest backup'],
      ['#/items/in-progress', 'Review the export checklist'],
      ['#/items/board?project=example%2Fproject&machine=laptop&q=export', 'Check the export format'],
      ['#/items/list?group=project', 'Check the export format'],
      ['#/items/list?group=status', 'Check the export format'],
      ['#/items/board?q=missing+export+fixture', 'No items match "missing export fixture"'],
      [project, 'Check the backup schedule'],
      ['#/items/inbox', 'Review the export checklist'],
      [question, 'asked you a question'],
    ] as const
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 844 })
      for (const [hash, ready] of screens) {
        await page.goto(host.url + hash)
        await expect(page.getByText(ready).first()).toBeVisible()
        const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa']).analyze()
        expect(violations.map(({ id, nodes }) => `${hash} at ${width}px: ${id} ${nodes.map((node) => node.target.join(' ')).join(', ')}`)).toEqual([])
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
      }
      if (width === 390) {
        await page.goto(host.url + '#/items/board')
        await page.getByRole('button', { name: 'Filters' }).press('Enter')
        const dialog = page.getByRole('dialog', { name: 'Filters' })
        await expect(dialog).toBeVisible()
        const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa']).analyze()
        expect(violations.map(({ id, nodes }) => `Filters at ${width}px: ${id} ${nodes.map((node) => node.target.join(' ')).join(', ')}`)).toEqual([])
        await page.keyboard.press('Escape')
        await expect(page.getByRole('button', { name: 'Filters' })).toBeFocused()
      }
      await page.goto(host.url + project)
      await page.getByRole('button', { name: 'Capture', exact: true }).press('Enter')
      const title = page.getByRole('textbox', { name: 'Title', exact: true })
      await expect(title).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(page.getByRole('button', { name: 'Capture', exact: true })).toBeFocused()
    }
  })
}
