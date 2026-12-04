/** The line icons the page uses, from the design system catalogue's sprite (components.html). */
export function IconSprite() {
  return (
    <svg className="sprite" aria-hidden="true" focusable="false">
      <symbol id="i-send" viewBox="0 0 16 16"><path d="M14.5 1.5 10 14.5l-2.5-6-6-2.5z" /><path d="M14.5 1.5l-7 7" /></symbol>
      <symbol id="i-check" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.5" /><path d="M5.8 8.2l1.5 1.5 2.9-3" /></symbol>
      <symbol id="i-close" viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8" /></symbol>
      <symbol id="i-plus" viewBox="0 0 16 16"><path d="M8 3v10M3 8h10" /></symbol>
      <symbol id="i-more" viewBox="0 0 16 16"><path d="M3.5 8h.01M8 8h.01M12.5 8h.01" /></symbol>
      <symbol id="i-menu" viewBox="0 0 16 16"><path d="M2.5 4h11M2.5 8h11M2.5 12h11" /></symbol>
      <symbol id="i-search" viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5 14 14" /></symbol>
      <symbol id="i-alert" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.5" /><path d="M8 5v3.5M8 10.8v.2" /></symbol>
      <symbol id="i-bold" viewBox="0 0 16 16"><path d="M4.5 2.5h4a2.75 2.75 0 0 1 0 5.5h-4zM4.5 8h4.75a2.75 2.75 0 0 1 0 5.5H4.5z" /></symbol>
      <symbol id="i-italic" viewBox="0 0 16 16"><path d="M7 2.5h5.5M3.5 13.5H9M9.75 2.5l-3.5 11" /></symbol>
      <symbol id="i-code" viewBox="0 0 16 16"><path d="M5.5 4.5 2.5 8l3 3.5M10.5 4.5l3 3.5-3 3.5" /></symbol>
      <symbol id="i-codeblock" viewBox="0 0 16 16"><rect x="2.5" y="2.5" width="11" height="11" rx="1.5" /><path d="M6.5 6l-2 2 2 2M9.5 6l2 2-2 2" /></symbol>
      <symbol id="i-list" viewBox="0 0 16 16"><path d="M5.5 4.5h8M5.5 8h8M5.5 11.5h8M2.5 4.5h.01M2.5 8h.01M2.5 11.5h.01" /></symbol>
      <symbol id="i-board" viewBox="0 0 16 16"><rect x="2.5" y="3" width="3" height="10" rx="1" /><rect x="6.5" y="3" width="3" height="7" rx="1" /><rect x="10.5" y="3" width="3" height="5" rx="1" /></symbol>
      <symbol id="i-filter" viewBox="0 0 16 16"><path d="M2.5 4h11M4.5 8h7M6.5 12h3" /></symbol>
      <symbol id="i-chevron" viewBox="0 0 16 16"><path d="m6 3.5 4.5 4.5L6 12.5" /></symbol>
      <symbol id="i-pr" viewBox="0 0 16 16"><circle cx="4.5" cy="3.5" r="1.5" /><circle cx="4.5" cy="12.5" r="1.5" /><circle cx="11.5" cy="12.5" r="1.5" /><path d="M4.5 5v6M11.5 11V6.5a2 2 0 0 0-2-2H7" /></symbol>
      <symbol id="i-link" viewBox="0 0 16 16"><path d="M6.8 9.2a2.5 2.5 0 0 0 3.5 0l2.2-2.2a2.5 2.5 0 0 0-3.5-3.5l-.8.8M9.2 6.8a2.5 2.5 0 0 0-3.5 0L3.5 9a2.5 2.5 0 0 0 3.5 3.5l.8-.8" /></symbol>
    </svg>
  )
}

export const Icon = ({ name }: { name: 'send' | 'check' | 'close' | 'search' | 'menu' | 'more' | 'plus' | 'alert' | 'bold' | 'italic' | 'code' | 'codeblock' | 'list' | 'link' | 'board' | 'filter' | 'chevron' | 'pr' }) => (
  <svg className="icon" aria-hidden="true"><use href={`#i-${name}`} /></svg>
)
