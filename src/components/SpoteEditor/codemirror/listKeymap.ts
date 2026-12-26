import { keymap, type EditorView, type KeyBinding } from '@codemirror/view'
import { EditorState, type ChangeSpec, type Line } from '@codemirror/state'
import { indentLess, indentMore } from '@codemirror/commands'
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language'

const LIST_LINE = /^(\s*)([-*+]|\d{1,9}[.)])(\s+)/
const QUOTED_LIST_LINE = /^\s*(>\s*)+([-*+]|\d{1,9}[.)])\s/

/** True when `line` sits inside a node whose name matches `name`. */
function isInside(state: EditorState, line: Line, name: RegExp): boolean {
  const tree = ensureSyntaxTree(state, line.to, 50) ?? syntaxTree(state)
  const pos = line.from + line.text.search(/\S|$/)
  for (let node: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(pos, 1); node; node = node.parent) {
    if (name.test(node.name)) return true
  }
  return false
}

const inCode = (state: EditorState, line: Line) => isInside(state, line, /^(FencedCode|CodeBlock)$/)
const indentOf = (line: Line) => line.text.search(/\S|$/)

function matchItem(state: EditorState, line: Line): RegExpExecArray | null {
  const match = LIST_LINE.exec(line.text)
  return match && !inCode(state, line) ? match : null
}

/**
 * Walks up from line `from` to the nearest list item whose indent passes
 * `accept`. `passedChildren` says whether a deeper item was skipped on the way.
 * Stops where the list ends.
 */
function findAbove(state: EditorState, from: number, accept: (indent: number) => boolean) {
  let passedChildren = false
  for (let n = from - 1; n >= 1; n--) {
    const line = state.doc.line(n)
    if (!line.text.trim()) continue
    const match = matchItem(state, line)
    if (match) {
      if (accept(match[1].length)) return { match, passedChildren }
      passedChildren = true
    } else if (!isInside(state, line, /^(BulletList|OrderedList)$/)) {
      break
    }
  }
  return { match: null, passedChildren }
}

/** Column where an item's text starts, which is where a child item has to begin. */
function contentColumn([, indent, marker, space]: RegExpExecArray): number {
  return indent.length + marker.length + (space.length > 4 ? 1 : space.length)
}

function shiftList(view: EditorView, direction: 1 | -1): boolean {
  const { state } = view
  const { from, to, empty } = state.selection.main
  const first = state.doc.lineAt(from).number
  const end = state.doc.lineAt(to)
  const last = !empty && to === end.from ? Math.max(first, end.number - 1) : end.number

  const selected: Line[] = []
  for (let n = first; n <= last; n++) selected.push(state.doc.line(n))

  if (selected.some((line) => QUOTED_LIST_LINE.test(line.text) && !inCode(state, line))) return true

  const item = selected.find((line) => matchItem(state, line))
  if (!item) {
    const command = direction === 1 ? indentMore : indentLess
    command(view)
    return true
  }

  const match = matchItem(state, item)!
  const indent = match[1].length
  let target: number
  let restart = false

  if (direction === 1) {
    const above = findAbove(state, item.number, (i) => i <= indent)
    if (!above.match || above.match[1].length !== indent) return true
    target = contentColumn(above.match)
    restart = !above.passedChildren && /^\d/.test(match[2])
  } else {
    if (indent === 0) return true
    target = findAbove(state, item.number, (i) => i < indent).match?.[1].length ?? 0
  }

  // Children and continuation lines below the selection move with their item.
  for (let n = last + 1; n <= state.doc.lines; n++) {
    const line = state.doc.line(n)
    if (line.text.trim() && indentOf(line) <= indent) break
    selected.push(line)
  }

  const delta = target - indent
  const changes: ChangeSpec[] = []
  for (const line of selected) {
    if (!line.text.trim()) continue
    if (delta > 0) changes.push({ from: line.from, insert: ' '.repeat(delta) })
    else changes.push({ from: line.from, to: line.from + Math.min(-delta, indentOf(line)) })
  }
  // An ordered list starting above 1 cannot interrupt the parent's text.
  if (restart) {
    const numberFrom = item.from + indent
    changes.push({ from: numberFrom, to: numberFrom + match[2].length - 1, insert: '1' })
  }

  const changeSet = state.changes(changes)
  view.dispatch({ changes: changeSet, selection: state.selection.map(changeSet, 1), userEvent: 'input.indent' })
  return true
}

/**
 * Tab / Shift-Tab in the raw editor: nest and un-nest list items, plain indent
 * elsewhere. Esc then Tab still moves focus out (CodeMirror built-in).
 */
export const listKeymapBindings: KeyBinding[] = [
  { key: 'Tab', preventDefault: true, run: (view) => shiftList(view, 1) },
  { key: 'Shift-Tab', preventDefault: true, run: (view) => shiftList(view, -1) },
]

export const listKeymap = keymap.of(listKeymapBindings)
