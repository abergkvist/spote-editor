import { describe, it, expect } from 'vitest'
import { EditorState, EditorSelection, Transaction, type TransactionSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { markdown } from '@codemirror/lang-markdown'
import { listKeymapBindings } from './listKeymap'

/** Runs a binding against `doc`; the cursor is at the end unless `selection` says otherwise. */
function run(key: 'Tab' | 'Shift-Tab', doc: string, selection = { anchor: doc.length, head: doc.length }) {
  const binding = listKeymapBindings.find((b) => b.key === key)
  const command = key === 'Shift-Tab' && binding?.shift ? binding.shift : binding?.run
  if (!command) throw new Error(`no binding for ${key}`)
  let state = EditorState.create({
    doc,
    selection: EditorSelection.range(selection.anchor, selection.head),
    extensions: [markdown()],
  })
  const view = {
    get state() { return state },
    dispatch: (spec: Transaction | TransactionSpec) => {
      state = spec instanceof Transaction ? spec.state : state.update(spec).state
    },
  } as unknown as EditorView
  const handled = command(view)
  return { handled, doc: state.doc.toString(), sel: state.selection.main }
}

describe('listKeymap', () => {
  it.each([
    ['nests a bullet', 'Tab', '- a\n- b', '- a\n  - b'],
    ['nests an ordered item and restarts at 1', 'Tab', '1. a\n2. b', '1. a\n   1. b'],
    ['aligns under a wide marker', 'Tab', '10. a\n11. b', '10. a\n    1. b'],
    ['joins an existing sublist', 'Tab', '1. a\n   1. b\n2. c', '1. a\n   1. b\n   2. c'],
    ['nests a task item', 'Tab', '- [ ] a\n- [ ] b', '- [ ] a\n  - [ ] b'],
    ['leaves the first item', 'Tab', '- a', '- a'],
    ['does not nest across a paragraph', 'Tab', '- a\n\nText\n\n- b', '- a\n\nText\n\n- b'],
    ['outdents one level', 'Shift-Tab', '1. a\n   1. b', '1. a\n1. b'],
    ['leaves a top-level item', 'Shift-Tab', '- a', '- a'],
    ['plain indent outside lists', 'Tab', 'hello', '  hello'],
    ['plain outdent outside lists', 'Shift-Tab', '  hello', 'hello'],
    ['plain indent in fenced code', 'Tab', '```\n1. a\n2. b', '```\n1. a\n  2. b'],
    ['leaves a quoted list', 'Tab', '> - a\n> - b', '> - a\n> - b'],
  ] as const)('%s', (_name, key, before, after) => {
    expect(run(key, before).doc).toBe(after)
  })

  it('moves the subtree along', () => {
    const doc = '- a\n- b\n  - c'
    expect(run('Tab', doc, { anchor: 7, head: 7 }).doc).toBe('- a\n  - b\n    - c')
  })

  it('indents all selected items', () => {
    const doc = '- a\n- b\n- c'
    expect(run('Tab', doc, { anchor: 4, head: doc.length }).doc).toBe('- a\n  - b\n  - c')
  })

  it('keeps the cursor after the indent when it was at the line start', () => {
    expect(run('Tab', '- a\n- b', { anchor: 4, head: 4 }).sel.head).toBe(6)
  })

  it('always handles the key, so focus stays in the editor', () => {
    expect(run('Tab', '- a').handled).toBe(true)
    expect(run('Shift-Tab', '- a').handled).toBe(true)
  })

  it.each([
    ['restarts a following sibling that becomes a first child', 'Shift-Tab', '1. a\n   1. b\n   2. c', '1. a\n   1. b', '1. a\n1. b\n   1. c'],
    ['keeps sub-items with the last item of a mixed selection', 'Tab', '- a\n  - b\n  - c\n- d\n  - e', 'c|d', '- a\n  - b\n    - c\n  - d\n    - e'],
    ['keeps a tab-indented child under its parent', 'Tab', '1. a\n2. b\n\t- c', '2. b', '1. a\n   1. b\n       - c'],
    ['nests a tab-indented item', 'Tab', '- a\n\t- b\n\t- c', '\t- c', '- a\n\t- b\n      - c'],
    ['nests an under-indented item', 'Tab', '1. a\n  - b', '- b', '1. a\n   - b'],
    ['gives each selected item its own width (Tab)', 'Tab', '1. a\n   - b\n   - c\n2. d', 'c|d', '1. a\n   - b\n     - c\n   2. d'],
    ['gives each selected item its own width (Shift-Tab)', 'Shift-Tab', '1. a\n   - b\n     - c\n   - d', 'c|d', '1. a\n   - b\n   - c\n- d'],
    ['moves the movable items when the selection starts at one that cannot', 'Shift-Tab', '- a\n  - b', 'a|b', '- a\n- b'],
    ['leaves a quoted continuation line', 'Tab', '> - a\n>   more', 'more', '> - a\n>   more'],
  ] as const)('%s', (_name, key, before, target, after) => {
    // `target` is text on the cursor line, or `first|last` for a selection.
    const [from, to] = target.split('|')
    const head = before.lastIndexOf(to ?? from) + (to ?? from).length
    const anchor = to ? before.indexOf(from) : head
    expect(run(key, before, { anchor, head }).doc).toBe(after)
  })
})
