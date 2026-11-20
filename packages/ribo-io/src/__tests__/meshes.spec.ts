// @vitest-environment node
// fflate does not take jsdom's Uint8Array for file data: node, with jsdom's XML parser only
import { beforeAll, describe, expect, it } from 'vitest'
import { JSDOM } from 'jsdom'
import { strToU8, zipSync } from 'fflate'
import { checkMesh, meshToStl, meshVolume, weldTriangles } from 'ribo-geometry'
import { read3mf, readStl } from '../meshes'

const cube = [
  [0, 0, 0], [10, 0, 0], [10, 10, 0], [0, 10, 0],
  [0, 0, 10], [10, 0, 10], [10, 10, 10], [0, 10, 10],
]
const faces = [
  [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4],
  [3, 7, 6], [3, 6, 2], [0, 4, 7], [0, 7, 3], [1, 2, 6], [1, 6, 5],
]
const corners = faces.flatMap((f) => f.flatMap((v) => cube[v]!))

describe('readStl', () => {
  it('reads binary STL', () => {
    const mesh = readStl(meshToStl(weldTriangles(corners)))
    expect(mesh.triangles.length / 3).toBe(12)
    expect(checkMesh(mesh).closed).toBe(true)
    expect(meshVolume(mesh)).toBeCloseTo(1000)
  })

  it('reads text STL', () => {
    const facets = faces.map((f) => `facet normal 0 0 0\nouter loop\n${f.map((v) => `vertex ${cube[v]!.join(' ')}`).join('\n')}\nendloop\nendfacet`)
    const mesh = readStl(strToU8(`solid test\n${facets.join('\n')}\nendsolid test\n`))
    expect(mesh.vertices.length / 3).toBe(8)
    expect(meshVolume(mesh)).toBeCloseTo(1000)
  })
})

const zip = (files: Record<string, string>) => zipSync(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)])))

beforeAll(() => {
  globalThis.DOMParser = new JSDOM().window.DOMParser
})

describe('read3mf', () => {
  const model = (unit: string, body: string) =>
    `<?xml version="1.0"?><model unit="${unit}" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">${body}</model>`
  const meshXml = `<mesh><vertices>${cube.map(([x, y, z]) => `<vertex x="${x}" y="${y}" z="${z}"/>`).join('')}</vertices><triangles>${faces.map(([a, b, c]) => `<triangle v1="${a}" v2="${b}" v3="${c}"/>`).join('')}</triangles></mesh>`
  const rels = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>`

  it('reads objects with units and placements', () => {
    const xml = model('centimeter', `<resources><object id="1" type="model">${meshXml}</object></resources><build><item objectid="1" transform="1 0 0 0 1 0 0 0 1 5 0 0"/></build>`)
    const mesh = read3mf(zip({ '_rels/.rels': rels, '3D/3dmodel.model': xml }))
    // 10 cm cube moved 5 cm along x: 100 mm wide, from x = 50 mm
    expect(meshVolume(mesh)).toBeCloseTo(1e6, -1)
    expect(Math.min(...Array.from(mesh.vertices).filter((_, i) => i % 3 === 0))).toBeCloseTo(50)
  })

  it('follows components into other model files', () => {
    const part = model('millimeter', `<resources><object id="7" type="model">${meshXml}</object></resources><build/>`)
    const root = model(
      'millimeter',
      `<resources><object id="1" type="model"><components><component p:path="/3D/Objects/part.model" objectid="7" transform="1 0 0 0 1 0 0 0 1 0 0 20"/><component p:path="/3D/Objects/part.model" objectid="7"/></components></object></resources><build><item objectid="1"/></build>`,
    )
    const mesh = read3mf(zip({ '_rels/.rels': rels, '3D/3dmodel.model': root, '3D/Objects/part.model': part }))
    expect(mesh.triangles.length / 3).toBe(24)
    expect(checkMesh(mesh).parts).toBe(2)
  })
})
