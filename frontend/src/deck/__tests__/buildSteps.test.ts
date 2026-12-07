/** A slide's build steps from its animations (p:timing), as PowerPoint writes them. */
import { describe, expect, it } from 'vitest'
import { buildBadges, buildState, clickLabel, onlyShapes, readBuild } from '../buildSteps'

let id = 10
/** One effect, as PowerPoint nests it: `p:par > p:cTn[presetClass][nodeType] > … p:spTgt`. */
const effect = (cls: string, nodeType: string, spid: number, paras?: [number, number]) => {
  const tgt = paras ? `<p:spTgt spid="${spid}"><p:txEl><p:pRg st="${paras[0]}" end="${paras[1]}"/></p:txEl></p:spTgt>` : `<p:spTgt spid="${spid}"/>`
  return `<p:par><p:cTn id="${id++}" presetID="1" presetClass="${cls}" presetSubtype="0" fill="hold" grpId="0" nodeType="${nodeType}"><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>` +
    `<p:set><p:cBhvr><p:cTn id="${id++}" dur="1" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst></p:cTn><p:tgtEl>${tgt}</p:tgtEl><p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr><p:to><p:strVal val="${cls === 'exit' ? 'hidden' : 'visible'}"/></p:to></p:set>` +
    `</p:childTnLst></p:cTn></p:par>`
}
/** A click group (or the effects as the slide appears): its effects in a subgroup each. */
const group = (click: boolean, ...effects: string[]) =>
  `<p:par><p:cTn id="${id++}" fill="hold"><p:stCondLst><p:cond delay="${click ? 'indefinite' : '0'}"/></p:stCondLst><p:childTnLst>` +
  effects.map((e) => `<p:par><p:cTn id="${id++}" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>${e}</p:childTnLst></p:cTn></p:par>`).join('') +
  `</p:childTnLst></p:cTn></p:par>`
const slide = (main: string, extra = '') =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree/></p:cSld>` +
  `<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst><p:seq concurrent="1" nextAc="seek"><p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst>${main}</p:childTnLst></p:cTn><p:prevCondLst/><p:nextCondLst/></p:seq>${extra}</p:childTnLst></p:cTn></p:par></p:tnLst></p:timing></p:sld>`

// Shapes: 2 title, 3 three bullets, 4 a picture, 5 a logo.
const XML = slide(
  group(false, effect('entr', 'afterEffect', 5)) + // the logo, as the slide appears
  group(true, effect('entr', 'clickEffect', 4)) + // click 1: the picture
  group(true, effect('entr', 'clickEffect', 3, [0, 0]), effect('entr', 'afterEffect', 3, [1, 1])) + // click 2: bullets 1, then 2
  group(true, effect('entr', 'clickEffect', 3, [2, 2])) + // click 3: bullet 3
  group(true, effect('exit', 'clickEffect', 4), effect('emph', 'withEffect', 2)), // click 4: the picture goes, the title pulses
)

describe('readBuild', () => {
  it('reads the effects, their clicks and targets', () => {
    const b = readBuild(XML)!
    expect(b.clicks).toBe(4)
    expect(b.effects.map((e) => `${e.click}:${e.kind}:${e.spid}${e.paras ? `#${e.paras.join('-')}` : ''}:${e.trigger}`)).toEqual([
      '0:entr:5:after',
      '1:entr:4:click',
      '2:entr:3#0-0:click',
      '2:entr:3#1-1:after',
      '3:entr:3#2-2:click',
      '4:exit:4:click',
      '4:emph:2:with',
    ])
  })

  it('none without animations; a triggered sequence alone isn\'t a build', () => {
    expect(readBuild(slide('').replace(/<p:timing>.*<\/p:timing>/, ''))).toBeNull()
    expect(readBuild(slide(''))).toBeNull()
    const triggered = `<p:seq concurrent="1" nextAc="seek"><p:cTn id="90" restart="whenNotActive" fill="hold" evtFilter="cancelBubble" nodeType="interactiveSeq"><p:childTnLst>${group(true, effect('entr', 'clickEffect', 7))}</p:childTnLst></p:cTn></p:seq>`
    expect(readBuild(slide('', triggered))).toBeNull()
  })
})

describe('buildState', () => {
  const b = readBuild(XML)!
  const at = (step: number) => {
    const s = buildState(b, step)
    return { hidden: [...s.hidden].sort(), paras: Object.fromEntries([...s.hiddenParas].map(([k, v]) => [k, [...v].sort()])) }
  }
  it('step 0: what enters later is hidden (the logo has appeared already)', () => {
    expect(at(0)).toEqual({ hidden: ['4'], paras: { 3: [0, 1, 2] } })
  })
  it('step by step', () => {
    expect(at(1)).toEqual({ hidden: [], paras: { 3: [0, 1, 2] } })
    expect(at(2)).toEqual({ hidden: [], paras: { 3: [2] } })
    expect(at(3)).toEqual({ hidden: [], paras: {} })
    expect(at(4)).toEqual({ hidden: ['4'], paras: {} }) // the picture's exit
  })
})

describe('badges', () => {
  it('per shape, per paragraph where its text builds', () => {
    const badges = buildBadges(readBuild(XML)!).map((x) => `${x.spid}${x.para != null ? `#${x.para}` : ''}=${x.label}`)
    expect(badges).toEqual(['5=0', '4=1, 4', '3#0=2', '3#1=2', '3#2=3', '2=4'])
  })
  it('click labels', () => {
    expect(clickLabel([3, 1, 2])).toBe('1–3')
    expect(clickLabel([2, 4])).toBe('2, 4')
    expect(clickLabel([1, 1])).toBe('1')
  })
})

describe('onlyShapes', () => {
  it("drops a deleted shape's effects; a click left empty goes and the later ones move up", () => {
    const b = readBuild(XML)!
    // Without the picture (4): click 1 (only it) goes; click 4 keeps the title's emphasis.
    const without = onlyShapes(b, new Set(['2', '3', '5']))!
    expect(without.clicks).toBe(3)
    expect(without.effects.map((e) => `${e.click}:${e.kind}:${e.spid}`)).toEqual(['0:entr:5', '1:entr:3', '1:entr:3', '2:entr:3', '3:emph:2'])
    expect(onlyShapes(b, new Set(['2', '3', '4', '5']))).toBe(b)
    expect(onlyShapes(b, new Set(['9']))).toBeNull()
  })
})
