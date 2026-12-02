import { Drawer, DrawerBackdrop, DrawerClose, DrawerContent, DrawerTitle, DrawerTrigger } from '@ui-sdk/react/drawer'
import { Input } from '@ui-sdk/react/input'
import { useEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react'
import { channelName } from './format.ts'
import { Icon } from './icons.tsx'
import { routeHref, type Route, type View } from './route.ts'

type NavigationProps = {
  view: View
  repos: string[]
  waiting: number
  navigate: (route: Route) => void
}

const phone = '(max-width: 800px)'

export function AppNavigation({ view, repos, waiting, navigate }: NavigationProps) {
  const [query, setQuery] = useState(view.kind === 'search' ? view.q : '')
  const [drawerOpen, setDrawerOpen] = useState(false)
  const drawerBody = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const menu = useRef<HTMLButtonElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const focusOnSearch = useRef(false)
  const followedLink = useRef(false)

  useEffect(() => {
    const width = matchMedia(phone)
    const onWidth = () => { if (!width.matches) setDrawerOpen(false) }
    width.addEventListener('change', onWidth)
    return () => width.removeEventListener('change', onWidth)
  }, [])

  // The drawer opens on its current row, centred, however it was opened: ui-sdk skips
  // `initialFocus` on a touch open, so the scroll lives here.
  useEffect(() => {
    if (!drawerOpen) return
    const frame = requestAnimationFrame(() => drawerBody.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'center' }))
    return () => cancelAnimationFrame(frame)
  }, [drawerOpen])

  function onSearch(event: FormEvent) {
    event.preventDefault()
    const q = query.trim()
    if (q) navigate({ view: { kind: 'search', q }, thread: null })
  }

  function showSearch() {
    if (search.current) search.current.focus()
    else {
      focusOnSearch.current = true
      navigate({ view: { kind: 'search', q: '' }, thread: null })
    }
  }

  function followLink(event: MouseEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    if (!(event.target instanceof Element) || !event.target.closest('a')) return
    followedLink.current = true
    setDrawerOpen(false)
  }

  const title = view.kind === 'channel' ? channelName(view.repo, repos)
    : view.kind === 'search' ? 'Search'
    : view.kind === 'not-found' ? 'Not found' : 'Needs you'
  const channelRoute = (repo: string | null): Route => ({
    view: { kind: 'channel', repo, tab: view.kind === 'channel' ? view.tab : 'todos', resolved: false },
    thread: null,
  })
  const nav = (
    <>
      <nav className="navlist" aria-label="Views">
        <a href={routeHref({ view: { kind: 'needs-you' }, thread: null })} aria-current={view.kind === 'needs-you' ? 'page' : undefined}>
          Needs you{waiting > 0 && <span className="count">{waiting}</span>}
        </a>
      </nav>
      <nav className="navlist" aria-label="Channels">
        <span className="group-label">Channels</span>
        {[null, ...repos].map((repo) => (
          <a key={repo ?? '#global'} href={routeHref(channelRoute(repo))}
            aria-current={view.kind === 'channel' && view.repo === repo ? 'page' : undefined}>
            {channelName(repo, repos)}
          </a>
        ))}
      </nav>
    </>
  )
  const searchForm = (mobile: boolean) => (
    <form role="search" className={mobile ? 'search mobile-search' : 'search'} onSubmit={onSearch}>
      <Icon name="search" />
      <Input type="search" data-size="sm" aria-label="Search todos and work" placeholder="Search" value={query}
        onChange={(event) => setQuery(event.target.value)}
        ref={mobile ? (input) => {
          search.current = input
          if (input && focusOnSearch.current) {
            focusOnSearch.current = false
            input.focus()
          }
        } : undefined} />
    </form>
  )

  return (
    <>
      <Drawer side="start" open={drawerOpen} onOpenChange={(open) => {
        if (open) followedLink.current = false
        setDrawerOpen(open)
      }}>
        <div className="appbar">
          <DrawerTrigger className="quiet-action" ref={menu} aria-label="Menu" aria-expanded={drawerOpen} aria-controls="mobile-navigation">
            <Icon name="menu" />
          </DrawerTrigger>
          <h1 ref={heading} tabIndex={-1}>{title}</h1>
          <button type="button" className="quiet-action" aria-label="Search" onClick={showSearch}><Icon name="search" /></button>
        </div>
        <DrawerBackdrop />
        <DrawerContent id="mobile-navigation" initialFocus={() => drawerBody.current?.querySelector<HTMLElement>('[aria-current="page"]')} finalFocus={() => followedLink.current ? heading.current : menu.current}>
          <header>
            <DrawerTitle>devchat</DrawerTitle>
            <DrawerClose aria-label="Close menu"><Icon name="close" /></DrawerClose>
          </header>
          <div ref={drawerBody} className="navigation drawer-body" onClick={followLink}>{nav}</div>
        </DrawerContent>
      </Drawer>
      {view.kind === 'search' && searchForm(true)}
      <aside className="sidebar navigation" aria-label="devchat">
        <p className="app-name">devchat</p>
        {searchForm(false)}
        {nav}
      </aside>
    </>
  )
}
