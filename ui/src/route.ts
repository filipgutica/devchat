import type { Tab } from './api.ts'

export type TrackerView =
  | { kind: 'tracker'; page: 'needs-you' | 'in-progress' | 'projects' }
  | { kind: 'tracker'; page: 'project'; repo: string | null; q: string }

export type View =
  | TrackerView
  | { kind: 'needs-you' }
  | { kind: 'channel'; repo: string | null; tab: Tab; resolved: boolean }
  | { kind: 'search'; q: string }
  /** A hash this page can't read, such as a malformed escape. */
  | { kind: 'not-found' }

/** The page's state, kept in the URL hash so a link or a reload opens the same view and thread. */
export type Route = { view: View; thread: string | null }

/** A repo label in a path: each segment encoded, so `%`, `?`, or `#` in a name stays part of it. */
const repoPath = (repo: string) => repo.split('/').map(encodeURIComponent).join('/')

/**
 * `#/needs-you`, `#/global`, `#/repo/<owner>/<repo>`, or `#/search`, with `tab`, `resolved`, `q`,
 * and `thread`. Any other path, such as the retired `#/guidance`, opens Needs you. A malformed repo path, such as a missing or empty segment or a bad escape, reads as not found.
 */
export function parseRoute(hash: string): Route {
  const [path = '', search = ''] = hash.replace(/^#/, '').split('?')
  const query = new URLSearchParams(search)
  const thread = query.get('thread')
  if (path === '' || path === '/' || path === '/items') return { view: { kind: 'tracker', page: 'needs-you' }, thread }
  if (path === '/items/in-progress') return { view: { kind: 'tracker', page: 'in-progress' }, thread }
  if (path === '/items/projects') return { view: { kind: 'tracker', page: 'projects' }, thread }
  if (path === '/items/inbox') return { view: { kind: 'tracker', page: 'project', repo: null, q: query.get('q') ?? '' }, thread }
  const named = query.get('tab')
  // Todos stays the tab a bare channel link opens, as it did before Messages came first.
  const tab: Tab = named === 'work' || named === 'messages' ? named : 'todos'
  const resolved = query.get('resolved') === '1'
  const itemProject = path.startsWith('/items/repo/')
  if (itemProject || path === '/repo' || path.startsWith('/repo/')) {
    // A repo is `<owner>/<name>`: exactly two non-empty segments, neither of which decodes to hold a
    // `/`. Anything else, such as `/repo/example/` or `/repo/example/one%2Ftwo`, is not found.
    const [, owner, name] = /^\/repo\/([^/]+)\/([^/]+)$/.exec(itemProject ? path.slice('/items'.length) : path) ?? []
    try {
      const parts = owner && name ? [owner, name].map(decodeURIComponent) : []
      if (parts.length === 2 && parts.every((part) => part !== '' && !part.includes('/'))) {
        const repo = parts.join('/')
        return { view: itemProject ? { kind: 'tracker', page: 'project', repo, q: query.get('q') ?? '' }
          : { kind: 'channel', repo, tab, resolved }, thread }
      }
    } catch {
      // A malformed escape, such as a lone `%`.
    }
    return { view: { kind: 'not-found' }, thread: null }
  }
  const view: View = path === '/global' ? { kind: 'channel', repo: null, tab, resolved }
    : path === '/search' ? { kind: 'search', q: query.get('q') ?? '' }
    : { kind: 'needs-you' }
  return { view, thread }
}

export function routeHref({ view, thread }: Route) {
  const query = new URLSearchParams()
  let path = '/needs-you'
  if (view.kind === 'tracker') {
    path = view.page === 'project' ? view.repo ? `/items/repo/${repoPath(view.repo)}` : '/items/inbox'
      : view.page === 'needs-you' ? '/items' : `/items/${view.page}`
    if (view.page === 'project' && view.q) query.set('q', view.q)
  } else if (view.kind === 'channel') {
    path = view.repo ? `/repo/${repoPath(view.repo)}` : '/global'
    if (view.tab !== 'todos') query.set('tab', view.tab)
    if (view.resolved) query.set('resolved', '1')
  } else if (view.kind === 'search') {
    path = '/search'
    query.set('q', view.q)
  }
  if (thread) query.set('thread', thread)
  const search = query.toString()
  return `#${path}${search ? `?${search}` : ''}`
}
