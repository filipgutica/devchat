import Markdown, { type Components, type ExtraProps } from 'react-markdown'
import remarkGfm from 'remark-gfm'

type Element = NonNullable<ExtraProps['node']>
type Child = Element['children'][number]

const allowedProtocols = new Set(['http:', 'https:', 'mailto:'])

/**
 * A link's URL, or undefined to show its text alone: http, https, mailto, and relative paths. The app
 * routes on the URL's hash, so a fragment other than an app route (`#/…`) would open "Not found".
 */
function linkUrl(url: string) {
  if (url.startsWith('#') && !url.startsWith('#/')) return undefined
  try {
    const parsed = new URL(url, 'https://example.com')
    return allowedProtocols.has(parsed.protocol) ? url : undefined
  } catch {
    return undefined
  }
}

function itemText(node: Child): string {
  if (node.type === 'text') return node.value
  if (node.type !== 'element' || node.tagName === 'ul' || node.tagName === 'ol') return ''
  return node.children.map(itemText).join('')
}

/** GFM puts a disabled checkbox at the start of a task, inside a paragraph in a loose list. */
function nameTaskCheckboxes() {
  function visit(parent: { children: readonly (Child | { type: 'doctype' })[] }) {
    for (const child of parent.children) {
      if (child.type !== 'element') continue
      if (child.tagName === 'li') {
        const first = child.children.find((node) => node.type === 'element')
        const box = first?.tagName === 'p' ? first.children.find((node) => node.type === 'element') : first
        if (box?.tagName === 'input' && box.properties.type === 'checkbox') {
          box.properties.ariaLabel = child.children.map(itemText).join('').replace(/\s+/g, ' ').trim() || 'Task'
        }
      }
      visit(child)
    }
  }
  return visit
}

const components = {
  a: ({ node: _node, href, children, ...props }) => href === undefined
    ? <span>{children}</span>
    : <a href={href} {...props}>{children}</a>,
  // No images: a picture's alt text stands in for it, so a linked badge still names its link.
  img: ({ alt }) => alt || null,
  h1: ({ node: _node, ...props }) => <h2 {...props} />,
  h2: ({ node: _node, ...props }) => <h3 {...props} />,
  h3: ({ node: _node, ...props }) => <h4 {...props} />,
  h4: ({ node: _node, ...props }) => <h5 {...props} />,
  h5: ({ node: _node, ...props }) => <h6 {...props} />,
  table: ({ node: _node, ...props }) => (
    <div className="table-scroll" role="region" aria-label="Table" tabIndex={0}><table {...props} /></div>
  ),
} satisfies Components

export function MessageMarkdown({ text }: { text: string }) {
  return (
    <Markdown components={components} remarkPlugins={[remarkGfm]} rehypePlugins={[nameTaskCheckboxes]}
      skipHtml urlTransform={linkUrl}>
      {text}
    </Markdown>
  )
}
