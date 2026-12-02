import { history, historyKeymap, insertNewline, standardKeymap } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { HighlightStyle, syntaxHighlighting, syntaxTree } from '@codemirror/language'
import { Compartment, EditorSelection, EditorState, Prec, Transaction } from '@codemirror/state'
import { Decoration, EditorView, keymap, placeholder, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { tags } from '@lezer/highlight'
import { useLayoutEffect, useRef } from 'react'

export const formats = [
  { label: 'Bold', icon: 'bold', before: '**', after: '**', shortcut: 'b' },
  { label: 'Italic', icon: 'italic', before: '*', after: '*', shortcut: 'i' },
  { label: 'Code', icon: 'code', before: '`', after: '`' },
  { label: 'Code block', icon: 'codeblock', before: '```\n', after: '\n```' },
  { label: 'List', icon: 'list', before: '- ', after: '' },
  { label: 'Link', icon: 'link', before: '[', after: ']()' },
] as const

type Format = (typeof formats)[number]

const highlighting = syntaxHighlighting(HighlightStyle.define([
  { tag: tags.processingInstruction, class: 'mk' },
  { tag: tags.strong, class: 'md-strong' },
  { tag: tags.emphasis, class: 'md-em' },
  { tag: tags.monospace, class: 'md-code' },
  { tag: [tags.link, tags.url], class: 'md-link' },
]))

const fenceLine = Decoration.line({ class: 'md-fence' })

function fencedLines(state: EditorState): DecorationSet {
  const { doc } = state
  const ranges: ReturnType<typeof fenceLine.range>[] = []
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name !== 'FencedCode') return
      const last = doc.lineAt(node.to).number
      for (let number = doc.lineAt(node.from).number; number <= last; number++) {
        ranges.push(fenceLine.range(doc.line(number).from))
      }
      return false
    },
  })
  return Decoration.set(ranges)
}

const fences = ViewPlugin.fromClass(class {
  decorations: DecorationSet

  constructor(view: EditorView) {
    this.decorations = fencedLines(view.state)
  }

  update({ startState, state }: ViewUpdate) {
    if (startState.doc !== state.doc || syntaxTree(startState) !== syntaxTree(state)) {
      this.decorations = fencedLines(state)
    }
  }
}, { decorations: (plugin) => plugin.decorations })

function applyFormat(view: EditorView, { before, after }: Format) {
  if (view.state.readOnly) return false
  const { anchor, head, from, to } = view.state.selection.main
  view.dispatch({
    changes: [{ from, insert: before }, { from: to, insert: after }],
    selection: EditorSelection.range(anchor + before.length, head + before.length),
    scrollIntoView: true,
    annotations: Transaction.userEvent.of('input'),
  })
  return true
}

const editorKeys = keymap.of([
  ...formats.flatMap((format) => 'shortcut' in format
    ? [{ key: 'Mod-' + format.shortcut, run: (view: EditorView) => applyFormat(view, format), preventDefault: true }]
    : []),
  ...standardKeymap.filter(({ key }) => key !== 'Enter'),
  ...historyKeymap,
])

type EditorOptions = {
  text: string
  label: string
  describedBy: string
  errorId: string
  busy: boolean
  offline: boolean
  onChange: (text: string) => void
  onSend: () => void
}

function fieldExtensions({ label, describedBy, errorId, busy, offline }: EditorOptions) {
  return [
    EditorState.readOnly.of(busy || offline),
    EditorView.editable.of(!offline),
    EditorView.contentAttributes.of({
      'aria-label': label,
      ...(describedBy && { 'aria-describedby': describedBy }),
      ...(errorId && { 'aria-invalid': 'true', 'aria-errormessage': errorId }),
      ...(offline ? { 'aria-disabled': 'true' } : { tabindex: '0' }),
      spellcheck: 'true',
      autocorrect: 'on',
      autocapitalize: 'sentences',
    }),
    placeholder(label),
  ]
}

function mountEditor(parent: HTMLDivElement, initial: EditorOptions) {
  const field = new Compartment()
  let options = initial
  const extensions = [
    EditorView.lineWrapping,
    markdown({ addKeymap: false, pasteURLAsLink: false }),
    highlighting,
    fences,
    history(),
    editorKeys,
    Prec.highest(EditorView.domEventHandlers({
      keydown(event, view) {
        if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return false
        if (view.state.readOnly) return true
        if (event.shiftKey) insertNewline(view)
        else options.onSend()
        return true
      },
      // A file is read and inserted later, even once the field is read-only; HTML with no plain text
      // (an image dragged from a page) would go in as markup. Text drops stay with the editor.
      drop: (event) => Boolean(event.dataTransfer && (event.dataTransfer.files.length || !event.dataTransfer.getData('text/plain'))),
    })),
    EditorView.updateListener.of(({ docChanged, state }) => {
      if (docChanged) options.onChange(state.doc.toString())
    }),
  ]
  const createState = () => EditorState.create({ doc: options.text, extensions: [...extensions, field.of(fieldExtensions(options))] })
  const view = new EditorView({ parent, state: createState() })

  return {
    focus: () => view.focus(),
    format(format: Format) {
      if (applyFormat(view, format)) view.focus()
    },
    update(next: EditorOptions) {
      const previous = options
      options = next
      if (view.state.doc.toString() !== next.text) {
        // An external replacement (such as a confirmed send) starts a new undo history.
        view.setState(createState())
      } else if (previous.label !== next.label || previous.describedBy !== next.describedBy ||
        previous.errorId !== next.errorId || previous.busy !== next.busy || previous.offline !== next.offline) {
        view.dispatch({ effects: field.reconfigure(fieldExtensions(next)) })
      }
    },
    destroy: () => view.destroy(),
  }
}

export function useComposerEditor(options: EditorOptions) {
  const mount = useRef<HTMLDivElement>(null)
  const editor = useRef<ReturnType<typeof mountEditor>>(null)

  useLayoutEffect(() => () => {
    editor.current?.destroy()
    editor.current = null
  }, [])

  useLayoutEffect(() => {
    if (editor.current) editor.current.update(options)
    else if (mount.current) editor.current = mountEditor(mount.current, options)
  })

  return { mount, editor }
}
