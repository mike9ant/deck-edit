/** A slide's animations carried along when it's pasted into another deck. */
import { describe, expect, it } from 'vitest'
import { remapTiming, shapeIdOf, timingOf } from '../slideTiming'
import { readBuild } from '../buildSteps'

const effect = (spid: number) =>
  `<p:par><p:cTn id="${spid}0" fill="hold"><p:stCondLst><p:cond delay="indefinite"/></p:stCondLst><p:childTnLst><p:par><p:cTn id="${spid}1" presetID="1" presetClass="entr" fill="hold" nodeType="clickEffect"><p:childTnLst><p:set><p:cBhvr><p:cTn id="${spid}2" dur="1"/><p:tgtEl><p:spTgt spid="${spid}"/></p:tgtEl></p:cBhvr></p:set></p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:par>`
const slide = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree/></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr><p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" nodeType="tmRoot"><p:childTnLst><p:seq concurrent="1"><p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst>${effect(4)}${effect(7)}</p:childTnLst></p:cTn></p:seq></p:childTnLst></p:cTn></p:par></p:tnLst><p:bldLst><p:bldP spid="4" grpId="0"/></p:bldLst></p:timing></p:sld>`

describe('slide timing', () => {
  it('taken from a slide, standing on its own (namespaced)', () => {
    const t = timingOf(slide)!
    expect(t.startsWith('<p:timing')).toBe(true)
    expect(t).toContain('xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"')
    expect(timingOf('<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld/></p:sld>')).toBeNull()
  })

  it('renumbered to the pasted shapes; a shape not pasted keeps its (dangling) number', () => {
    const t = remapTiming(timingOf(slide)!, new Map([['4', '12']]))
    const b = readBuild(`<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld/>${t}</p:sld>`)!
    expect(b.effects.map((e) => e.spid)).toEqual(['12', '7'])
    expect(t).toContain('<p:bldP spid="12"')
    expect(t).not.toContain('cTn id="12"') // only shape references change
  })

  it("a copied shape's id", () => {
    expect(shapeIdOf('<p:sp><p:nvSpPr><p:cNvPr id="23" name="Title 1"/></p:nvSpPr></p:sp>')).toBe('23')
    expect(shapeIdOf('<p:pic><p:nvPicPr><p:cNvPr descr="x" id="5" name="Picture"/></p:nvPicPr></p:pic>')).toBe('5')
  })
})
