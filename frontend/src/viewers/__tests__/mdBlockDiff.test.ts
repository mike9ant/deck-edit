/** Comparing two versions of a Markdown file block by block, and marking an edited block's words. */
import { describe, expect, it } from 'vitest'
import { blocksOf, compareBlocks, GONE_ATTR, markWordChanges } from '../mdBlockDiff'

const before = `# Plan

The ROI model is in the appendix.

- First item
- Second item stays
- Third item stays here

| a | b |
|---|---|
| 1 | 2 |

Old closing paragraph that goes away.

[ref]: https://example.com
`
const after = `# Plan

The ROI model is now in section two.

- First item
- Second item stays
- Third item stays here today

| a | b |
|---|---|
| 1 | 3 |

A brand new paragraph about something else entirely.
`

describe('blocksOf', () => {
  it('splits a file into blocks, each list item its own, definitions apart', () => {
    const { blocks, defs } = blocksOf(before)
    expect(blocks.map((b) => b.kind)).toEqual(['heading1', 'paragraph', 'listItem', 'listItem', 'listItem', 'table', 'paragraph'])
    expect(blocks[2].src).toBe('- First item')
    expect(blocks.map((b) => before.slice(b.at, b.at + b.src.length))).toEqual(blocks.map((b) => b.src))
    expect(blocks[1].text).toBe('The ROI model is in the appendix.')
    expect(defs).toBe('[ref]: https://example.com')
  })
})

describe('compareBlocks', () => {
  it('kept, edited in place, structural edits as removed + added, removed and added', () => {
    const { rows } = compareBlocks(before, after)
    const view = rows.map((r) => `${r.k}:${r.block.kind}`)
    expect(view).toEqual([
      'same:heading1',
      'edit:paragraph',
      'same:listItem',
      'same:listItem',
      'edit:listItem',
      'table:table',
      'del:paragraph',
      'add:paragraph',
    ])
    const edit = rows[1]
    const ops = edit.k === 'edit' ? edit.ops : []
    const of = (k: string) => ops.filter((o) => o.k === k).map((o) => o.t).join(' ')
    expect([of('same'), of('del'), of('add')]).toEqual(['The ROI model is in', 'the appendix.', 'now section two.'])
  })

  it('a formatting-only change is an edit with no changed words', () => {
    const { rows } = compareBlocks('Some plain words here.\n', 'Some **plain** words here.\n')
    expect(rows).toHaveLength(1)
    expect(rows[0].k).toBe('edit')
    expect(rows[0].k === 'edit' && rows[0].ops.every((o) => o.k === 'same')).toBe(true)
  })

  it('an edited code block: line by line', () => {
    const code = (body: string) => `Intro.\n\n\`\`\`xlang\n${body}\n\`\`\`\n`
    const { rows } = compareBlocks(code('struct C {\n    this:ref Data item;\n    int n;\n}'), code('struct C {\n    lref Data item;\n    int n;\n    int m;\n}'))
    expect(rows.map((r) => r.k)).toEqual(['same', 'code'])
    const row = rows[1]
    expect(row.k === 'code' && row.block.lang).toBe('xlang')
    expect(row.k === 'code' && row.lines).toEqual([
      { k: 'same', t: 'struct C {' },
      { k: 'del', t: '    this:ref Data item;' },
      { k: 'add', t: '    lref Data item;' },
      { k: 'same', t: '    int n;' },
      { k: 'add', t: '    int m;' },
      { k: 'same', t: '}' },
    ])
  })

  it('an edited table: row by row, words in a row edited in part', () => {
    const table = (rows: string) => `| Plan | Price | Seats |\n|---|---|---|\n${rows}\n`
    const { rows } = compareBlocks(
      table('| Basic | $10 per month | 1 |\n| Team plan for small groups | $50 per month | 10 |\n| Old legacy tier | $5 | 1 |'),
      table('| Basic | $12 per month | 1 |\n| Team plan for small groups | $50 per month | 10 |\n| Enterprise | Call us | Unlimited |'),
    )
    expect(rows.map((r) => r.k)).toEqual(['table'])
    const ops = rows[0].k === 'table' ? rows[0].rows : []
    expect(ops.map((o) => o.k)).toEqual(['same', 'edit', 'same', 'del', 'add'])
    const edit = ops[1].k === 'edit' ? ops[1].cells : []
    expect(edit[0].every((o) => o.k === 'same')).toBe(true)
    expect(edit[1].filter((o) => o.k !== 'same').map((o) => `${o.k}:${o.t}`)).toEqual(['del:$10', 'add:$12'])
  })

  it('a table whose columns changed: removed + added whole', () => {
    const { rows } = compareBlocks('| a | b |\n|---|---|\n| 1 | 2 |\n', '| a | b | c |\n|---|---|---|\n| 1 | 2 | 3 |\n')
    expect(rows.map((r) => r.k)).toEqual(['del', 'add'])
  })

  it('identical files: all kept', () => {
    expect(compareBlocks(before, before).rows.every((r) => r.k === 'same')).toBe(true)
  })
})

describe('markWordChanges', () => {
  const mount = (html: string) => {
    const el = document.createElement('div')
    el.innerHTML = html
    document.body.appendChild(el)
    return el
  }

  it('inserts removed words and returns ranges for added ones', () => {
    const el = mount('<p>The <strong>ROI</strong> model is now in section two.</p>')
    const ranges = markWordChanges(el, [
      { k: 'same', t: 'The ROI model is' },
      { k: 'del', t: 'in the appendix.' },
      { k: 'add', t: 'now in section two.' },
    ])!
    expect(ranges.map((r) => r.toString())).toEqual(['now in section two.'])
    expect([...el.querySelectorAll(`[${GONE_ATTR}]`)].map((g) => g.textContent)).toEqual(['in the appendix. '])
    expect(el.textContent).toBe('The ROI model is in the appendix. now in section two.')
  })

  it('words split across block elements (a list item with two paragraphs) still count', () => {
    const el = mount('<ul><li><p>one</p><p>two three</p></li></ul>')
    expect(markWordChanges(el, [{ k: 'same', t: 'one two' }, { k: 'add', t: 'three' }])!.map((r) => r.toString())).toEqual(['three'])
  })

  it("leaves the block alone when its words aren't the ones compared", () => {
    const el = mount('<p>Different text entirely</p>')
    expect(markWordChanges(el, [{ k: 'same', t: 'one two' }])).toBeNull()
    expect(el.innerHTML).toBe('<p>Different text entirely</p>')
  })
})
