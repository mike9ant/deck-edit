import JSZip from 'jszip'
import { pruneAnimations, repairPackage, uniqueShapeIds } from '../packageHygiene'
import { readBuild } from '../buildSteps'

const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const rels = (items: [string, string, string][]) =>
  `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items
    .map(([id, type, target]) => `<Relationship Id="${id}" Type="${R}/${type}" Target="${target}"/>`)
    .join('')}</Relationships>`

/** slide1 + its notes; slide2 = a duplicate of slide1 pointing at notes1; notes3 belongs to a deleted slide3. */
async function fixture() {
  const z = new JSZip()
  z.file('[Content_Types].xml', '<Types><Override PartName="/ppt/notesSlides/notesSlide1.xml" ContentType="x"/><Override PartName="/ppt/notesSlides/notesSlide3.xml" ContentType="x"/></Types>')
  z.file('ppt/slides/slide1.xml', '<sld/>')
  z.file('ppt/slides/slide2.xml', '<sld/>')
  z.file('ppt/slides/_rels/slide1.xml.rels', rels([['rId1', 'notesSlide', '../notesSlides/notesSlide1.xml']]))
  z.file('ppt/slides/_rels/slide2.xml.rels', rels([['rId1', 'notesSlide', '../notesSlides/notesSlide1.xml']]))
  z.file('ppt/notesSlides/notesSlide1.xml', '<notes>speaker notes</notes>')
  z.file('ppt/notesSlides/_rels/notesSlide1.xml.rels', rels([['rId2', 'slide', '../slides/slide1.xml']]))
  z.file('ppt/notesSlides/notesSlide3.xml', '<notes/>')
  z.file('ppt/notesSlides/_rels/notesSlide3.xml.rels', rels([['rId2', 'slide', '../slides/slide3.xml']]))
  return z.generateAsync({ type: 'uint8array' })
}

describe('repairPackage', () => {
  it('drops orphaned notes pages and gives duplicated slides their own', async () => {
    const { bytes, report } = await repairPackage(await fixture())
    expect(report.removedNotes).toEqual(['ppt/notesSlides/notesSlide3.xml'])
    expect(report.createdNotes).toEqual(['ppt/notesSlides/notesSlide2.xml'])
    const z = await JSZip.loadAsync(bytes)
    expect(z.file('ppt/notesSlides/notesSlide3.xml')).toBeNull()
    expect(await z.file('ppt/slides/_rels/slide2.xml.rels')!.async('string')).toContain('../notesSlides/notesSlide2.xml')
    expect(await z.file('ppt/notesSlides/_rels/notesSlide2.xml.rels')!.async('string')).toContain('../slides/slide2.xml')
    expect(await z.file('ppt/notesSlides/notesSlide2.xml')!.async('string')).toBe('<notes>speaker notes</notes>')
    const ct = await z.file('[Content_Types].xml')!.async('string')
    expect(ct).not.toContain('notesSlide3.xml')
    expect(ct).toContain('/ppt/notesSlides/notesSlide2.xml')
    // Idempotent.
    expect((await repairPackage(bytes)).report).toEqual({ removedNotes: [], createdNotes: [], prunedAnimations: [] })
  })

  it('hands a notes page to the duplicate when its original slide was deleted', async () => {
    const z = await JSZip.loadAsync(await fixture())
    z.remove('ppt/slides/slide1.xml')
    z.remove('ppt/slides/_rels/slide1.xml.rels')
    const { bytes } = await repairPackage(await z.generateAsync({ type: 'uint8array' }))
    const out = await JSZip.loadAsync(bytes)
    expect(await out.file('ppt/notesSlides/_rels/notesSlide1.xml.rels')!.async('string')).toContain('../slides/slide2.xml')
    expect(out.file('ppt/notesSlides/notesSlide1.xml')).not.toBeNull()
  })

  it('returns a clean package untouched', async () => {
    const z = await JSZip.loadAsync(await fixture())
    z.remove('ppt/slides/slide2.xml')
    z.remove('ppt/slides/_rels/slide2.xml.rels')
    z.remove('ppt/notesSlides/notesSlide3.xml')
    z.remove('ppt/notesSlides/_rels/notesSlide3.xml.rels')
    const clean = await z.generateAsync({ type: 'uint8array' })
    const { bytes } = await repairPackage(clean)
    expect(bytes).toBe(clean)
  })
})


describe('uniqueShapeIds', () => {
  const sp = (id: number, name: string) => `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/></p:nvSpPr></p:sp>`
  it('renumbers later duplicates, keeping the first, deterministically', () => {
    const xml = `<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/></p:nvGrpSpPr>${sp(11, 'A')}${sp(30, 'B')}${sp(11, 'C')}${sp(11, 'D')}${sp(30, 'E')}</p:spTree>`
    const out = uniqueShapeIds(xml)
    const ids = [...out.matchAll(/id="(\d+)" name="(\w*)"/g)].map((m) => `${m[2] || 'root'}=${m[1]}`)
    expect(ids).toEqual(['root=1', 'A=11', 'B=30', 'C=31', 'D=32', 'E=33'])
    expect(uniqueShapeIds(xml)).toBe(out)
  })
  it('leaves a slide without duplicates byte-for-byte', () => {
    const xml = `<p:spTree>${sp(2, 'A')}${sp(3, 'B')}</p:spTree>`
    expect(uniqueShapeIds(xml)).toBe(xml)
  })
})

describe('pruneAnimations', () => {
  let n = 100
  const effect = (cls: string, nodeType: string, spid: number) =>
    `<p:par><p:cTn id="${n++}" presetID="1" presetClass="${cls}" fill="hold" grpId="0" nodeType="${nodeType}"><p:childTnLst><p:set><p:cBhvr><p:cTn id="${n++}" dur="1"/><p:tgtEl><p:spTgt spid="${spid}"/></p:tgtEl></p:cBhvr></p:set></p:childTnLst></p:cTn></p:par>`
  const click = (...effects: string[]) =>
    `<p:par><p:cTn id="${n++}" fill="hold"><p:stCondLst><p:cond delay="indefinite"/></p:stCondLst><p:childTnLst><p:par><p:cTn id="${n++}" fill="hold"><p:childTnLst>${effects.join('')}</p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:par>`
  const shapes = (ids: number[]) => ids.map((id) => `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="S${id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/></p:sp>`).join('')
  const slide = (ids: number[], main: string, blds = '') =>
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${shapes(ids)}</p:spTree></p:cSld>` +
    `<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst><p:seq concurrent="1" nextAc="seek"><p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst>${main}</p:childTnLst></p:cTn></p:seq></p:childTnLst></p:cTn></p:par></p:tnLst>${blds ? `<p:bldLst>${blds}</p:bldLst>` : ''}</p:timing></p:sld>`
  const main = click(effect('entr', 'clickEffect', 3)) + click(effect('entr', 'clickEffect', 4)) + click(effect('exit', 'clickEffect', 3), effect('emph', 'withEffect', 4))
  const blds = '<p:bldP spid="3" grpId="0" build="p"/><p:bldP spid="4" grpId="0"/>'

  it('a deleted shape\'s effects go, its click with them; the others stay', () => {
    const out = pruneAnimations(slide([2, 3], main, blds))!
    expect(out.startsWith('<?xml')).toBe(true)
    const b = readBuild(out)!
    expect(b.clicks).toBe(2)
    expect(b.effects.map((e) => `${e.click}:${e.kind}:${e.spid}`)).toEqual(['1:entr:3', '2:exit:3'])
    expect(out).toContain('<p:bldP spid="3"')
    expect(out).not.toContain('spid="4"')
  })

  it('a click whose opening effect went stays a click (its other effects still wait for it)', () => {
    // Without shape 3: click 1 (only its entrance) goes; click 3 keeps 4's emphasis, still on a click.
    const b = readBuild(pruneAnimations(slide([2, 4], main, blds))!)!
    expect(b.clicks).toBe(2)
    expect(b.effects.map((e) => `${e.click}:${e.kind}:${e.spid}:${e.trigger}`)).toEqual(['1:entr:4:click', '2:emph:4:with'])
  })

  it('no effect left: no p:timing', () => {
    const out = pruneAnimations(slide([2], main, blds))!
    expect(out).not.toContain('timing')
    expect(out).toContain('<p:cNvPr id="2"')
  })

  it('all targets there (or no animations): unchanged', () => {
    expect(pruneAnimations(slide([2, 3, 4], main, blds))).toBeNull()
    expect(pruneAnimations('<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld/></p:sld>')).toBeNull()
  })
})
