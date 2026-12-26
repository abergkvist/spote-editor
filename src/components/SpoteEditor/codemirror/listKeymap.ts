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
const leadingSpace = (line: Line) => line.text.search(/\S|$/)

/** Screen column after `text`, with tab stops every 4 as markdown defines them. */
function columnAfter(text: string, start = 0): number {
  let column = start
  for (const char of text) column += char === '\t' ? 4 - (column % 4) : 1
  return column
}

const indentOf = (line: Line) => columnAfter(line.text.slice(0, leadingSpace(line)))

/** A list inside a blockquote, continuation lines included. */
function inQuotedList(state: EditorState, line: Line): boolean {
  if (inCode(state, line)) return false
  if (QUOTED_LIST_LINE.test(line.text)) return true
  return isInside(state, line, /^Blockquote$/) && isInside(state, line, /^(BulletList|OrderedList)$/)
}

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
      if (accept(indentOf(line))) return { line, match, passedChildren }
      passedChildren = true
    } else if (!isInside(state, line, /^(BulletList|OrderedList)$/)) {
      break
    }
  }
  return null
}

/** Column where an item's text starts, which is where a child item has to begin. */
function contentColumn([, indent, marker, space]: RegExpExecArray): number {
  const markerEnd = columnAfter(indent) + marker.length
  const width = columnAfter(space, markerEnd) - markerEnd
  return markerEnd + (width > 4 ? 1 : width)
}

/** Replaces a line's indentation so that its text starts `delta` columns over. */
function reindent(line: Line, delta: number): ChangeSpec {
  const length = leadingSpace(line)
  const column = Math.max(0, indentOf(line) + delta)
  // Tabs don't add up to columns predictably, so those are rewritten as spaces.
  if (line.text.slice(0, length).includes('\t')) {
    return { from: line.from, to: line.from + length, insert: ' '.repeat(column) }
  }
  return delta > 0
    ? { from: line.from, insert: ' '.repeat(delta) }
    : { from: line.from, to: line.from + length - column }
}

/** Sets the number of the ordered item on `line` to 1, keeping `.` or `)`. */
function restartAtOne(line: Line, [, , marker]: RegExpExecArray): ChangeSpec {
  const from = line.from + leadingSpace(line)
  return { from, to: from + marker.length - 1, insert: '1' }
}

/**
 * Moves the list item on line `n`, with everything nested under it, one level.
 * Returns the last line moved and the changes, or null if it cannot move.
 */
function moveItem(state: EditorState, n: number, direction: 1 | -1, selectionEnd: number) {
  const item = state.doc.line(n)
  const match = matchItem(state, item)
  if (!match) return null
  const indent = indentOf(item)
  const ordered = /^\d/.test(match[2])

  let target: number
  let restart = false
  if (direction === 1) {
    const above = findAbove(state, n, (i) => i <= indent)
    if (!above || contentColumn(above.match) <= indent) return null
    target = contentColumn(above.match)
    restart = ordered && !above.passedChildren
  } else {
    if (indent === 0) return null
    const parent = findAbove(state, n, (i) => i < indent)
    target = parent ? indentOf(parent.line) : 0
  }

  // Children and continuation lines move with their item.
  const moved = [item]
  let hasChildItems = false
  let end = n
  for (let m = n + 1; m <= state.doc.lines; m++) {
    const line = state.doc.line(m)
    if (!line.text.trim()) continue
    if (indentOf(line) <= indent) break
    hasChildItems ||= matchItem(state, line) !== null
    moved.push(line)
    end = m
  }

  const delta = target - indent
  const changes = moved.map((line) => reindent(line, delta))
  // An ordered list starting above 1 cannot interrupt the parent's text.
  if (restart) changes.push(restartAtOne(item, match))

  // Outdenting can turn the next sibling into this item's first child.
  if (direction === -1 && !hasChildItems) {
    for (let m = end + 1; m <= state.doc.lines; m++) {
      const line = state.doc.line(m)
      if (!line.text.trim()) continue
      const next = matchItem(state, line)
      const newContent = contentColumn(match) + delta
      // A selected item moves on its own turn.
      if (m > selectionEnd && next && /^\d/.test(next[2]) && indentOf(line) >= newContent) {
        changes.push(restartAtOne(line, next))
      }
      break
    }
  }
  return { end, changes }
}

function shiftList(view: EditorView, direction: 1 | -1): boolean {
  const { state } = view
  const { from, to, empty } = state.selection.main
  const first = state.doc.lineAt(from).number
  const end = state.doc.lineAt(to)
  const last = !empty && to === end.from ? Math.max(first, end.number - 1) : end.number

  const selected: Line[] = []
  for (let n = first; n <= last; n++) selected.push(state.doc.line(n))

  if (selected.some((line) => inQuotedList(state, line))) return true

  if (!selected.some((line) => matchItem(state, line))) {
    const command = direction === 1 ? indentMore : indentLess
    command(view)
    return true
  }

  // Each item moves by its own width, measured against the items already moved.
  let next = state
  let total = state.changes([])
  for (let n = first; n <= last; n++) {
    const result = moveItem(next, n, direction, last)
    if (!result) continue
    const changes = next.changes(result.changes)
    total = total.compose(changes)
    next = next.update({ changes }).state
    n = result.end
  }

  if (!total.empty) {
    view.dispatch({ changes: total, selection: state.selection.map(total, 1), userEvent: 'input.indent' })
  }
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
