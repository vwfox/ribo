// @vitest-environment node
// OpenCascade runs in node here; the kernel worker is not needed
import { beforeAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { setOC } from 'replicad'
import type { MeasurePick, PlannedFeature } from 'ribo-contracts/geometry'
import { encodeMesh, IDENTITY, meshDisplayBody, translation, weldTriangles } from 'ribo-geometry'
import { buildDesign, meshBody } from '../build'
import { measure } from '../measure'

const require = createRequire(import.meta.url)

beforeAll(async () => {
  const init = (await import('replicad-opencascadejs')).default as unknown as (options: object) => Promise<unknown>
  setOC((await init({ wasmBinary: readFileSync(require.resolve('replicad-opencascadejs/wasm')) })) as never)
}, 60_000)

/** A 40 × 20 plate, 5 thick, with a hole of radius 4 at the origin; and a second sketch for a part placed elsewhere */
const plan = (): PlannedFeature[] => {
  const rectangle = (x0: number, y0: number, x1: number, y1: number) => [
    { kind: 'line' as const, from: [x0, y0] as [number, number], to: [x1, y0] as [number, number] },
    { kind: 'line' as const, from: [x1, y0] as [number, number], to: [x1, y1] as [number, number] },
    { kind: 'line' as const, from: [x1, y1] as [number, number], to: [x0, y1] as [number, number] },
    { kind: 'line' as const, from: [x0, y1] as [number, number], to: [x0, y0] as [number, number] },
  ]
  const frame = { origin: [0, 0, 0] as [number, number, number], x: [1, 0, 0] as [number, number, number], y: [0, 1, 0] as [number, number, number], normal: [0, 0, 1] as [number, number, number] }
  const outline = (r: number) => [{ kind: 'circle' as const, center: [0, 0] as [number, number], radius: r }]
  return [
    {
      kind: 'sketch',
      index: 0,
      component: 0,
      frame,
      curves: [],
      regions: [{ outer: rectangle(-20, -10, 20, 10), holes: [outline(4)], outline: [], holeOutlines: [], area: 0, inside: [10, 0], depth: 0 }],
    },
    { kind: 'extrude', index: 1, component: 0, sketch: 0, profiles: [0], operation: 'NewBody', distance: 5, direction: 'OneSide' },
  ]
}

/** The shown face all of whose corners pass the test */
const faceNear = (mesh: ReturnType<typeof meshBody>, test: (p: number[]) => boolean) =>
  mesh.faces.findIndex((f) =>
    Array.from({ length: f.count }, (_, i) => mesh.triangles[f.start + i]!).every((v) => test([mesh.vertices[v * 3]!, mesh.vertices[v * 3 + 1]!, mesh.vertices[v * 3 + 2]!])),
  )
const edgeNear = (mesh: ReturnType<typeof meshBody>, test: (p: number[]) => boolean) =>
  mesh.edgeGroups.findIndex((g) => {
    const points = Array.from({ length: g.count / 3 }, (_, i) => [mesh.edges[g.start + i * 3]!, mesh.edges[g.start + i * 3 + 1]!, mesh.edges[g.start + i * 3 + 2]!])
    return points.every(test)
  })

describe('measure', () => {
  const built = () => buildDesign({ features: plan() })

  it('finds the shown face and edge, as numbered in the display mesh', () => {
    const design = built()
    const mesh = meshBody(design.bodies[0]!, 0)
    const top = faceNear(mesh, (p) => Math.abs(p[2]! - 5) < 1e-6)
    const hole = edgeNear(mesh, (p) => Math.abs(Math.hypot(p[0]!, p[1]!) - 4) < 1e-3 && Math.abs(p[2]! - 5) < 1e-6)
    const result = measure(design, [{ body: 0, kind: 'face', index: top }, { body: 0, kind: 'edge', index: hole }], [IDENTITY])
    expect(result.entities[0]).toMatchObject({ shape: 'plane', area: expect.closeTo(800 - Math.PI * 16, 6), direction: [0, 0, 1] })
    // OpenCascade splits the hole's rim into two half circles
    expect(result.entities[1]).toMatchObject({ shape: 'arc', radius: expect.closeTo(4, 9), center: [expect.closeTo(0, 9), expect.closeTo(0, 9), expect.closeTo(5, 9)] })
    expect(result.distance).toBeCloseTo(0, 9)
  })

  it('measures the distance and angle of two faces, and the axis of a hole', () => {
    const design = built()
    const mesh = meshBody(design.bodies[0]!, 0)
    const top = faceNear(mesh, (p) => Math.abs(p[2]! - 5) < 1e-6)
    const bottom = faceNear(mesh, (p) => Math.abs(p[2]!) < 1e-6)
    const left = faceNear(mesh, (p) => Math.abs(p[0]! + 20) < 1e-6)
    const bore = faceNear(mesh, (p) => Math.abs(Math.hypot(p[0]!, p[1]!) - 4) < 1e-3)
    const picks = (a: number, b: number): MeasurePick[] => [{ body: 0, kind: 'face', index: a }, { body: 0, kind: 'face', index: b }]
    expect(measure(design, picks(top, bottom), [IDENTITY])).toMatchObject({ distance: expect.closeTo(5, 9), angle: expect.closeTo(0, 6) })
    expect(measure(design, picks(top, left), [IDENTITY]).angle).toBeCloseTo(90, 6)
    const hole = measure(design, picks(bore, left), [IDENTITY])
    expect(hole.entities[0]).toMatchObject({ shape: 'cylinder', radius: expect.closeTo(4, 9) })
    expect(hole.distance).toBeCloseTo(16, 9)
  })

  it('measures where the assembly puts a part', () => {
    const design = built()
    const mesh = meshBody(design.bodies[0]!, 0)
    const top = faceNear(mesh, (p) => Math.abs(p[2]! - 5) < 1e-6)
    const result = measure(design, [{ body: 0, kind: 'face', index: top }], [translation([0, 0, 7])])
    expect(result.entities[0]!.area).toBeCloseTo(800 - Math.PI * 16, 6)
    const hole = edgeNear(mesh, (p) => Math.abs(Math.hypot(p[0]!, p[1]!) - 4) < 1e-3 && Math.abs(p[2]! - 5) < 1e-6)
    expect(measure(design, [{ body: 0, kind: 'edge', index: hole }], [translation([0, 0, 7])]).entities[0]!.center![2]).toBeCloseTo(12, 9)
  })

  it('measures on a reference mesh by its triangles', () => {
    const P = (x: number, y: number, z: number) => [x * 10, y * 10, z * 10]
    const quads = [
      [P(0, 0, 0), P(0, 1, 0), P(1, 1, 0), P(1, 0, 0)],
      [P(0, 0, 1), P(1, 0, 1), P(1, 1, 1), P(0, 1, 1)],
      [P(0, 0, 0), P(1, 0, 0), P(1, 0, 1), P(0, 0, 1)],
      [P(0, 1, 0), P(0, 1, 1), P(1, 1, 1), P(1, 1, 0)],
      [P(0, 0, 0), P(0, 0, 1), P(0, 1, 1), P(0, 1, 0)],
      [P(1, 0, 0), P(1, 1, 0), P(1, 1, 1), P(1, 0, 1)],
    ]
    const cube = weldTriangles(quads.flatMap(([a, b, c, d]) => [...a!, ...b!, ...c!, ...a!, ...c!, ...d!]))
    const design = buildDesign({ features: [{ kind: 'mesh', index: 0, component: 0, mesh: encodeMesh(cube), scale: 1, mode: 'reference', operation: 'NewBody' }] })
    expect(design.bodies).toHaveLength(0)
    // Faces of the shown reference: find bottom and top by their normals
    const shown = meshDisplayBody(cube, 0)
    const top = shown.faces.findIndex((f) => f.plane && f.plane.normal[2] > 0.99)
    const bottom = shown.faces.findIndex((f) => f.plane && f.plane.normal[2] < -0.99)
    const result = measure(design, [{ body: 0, kind: 'face', index: top }, { body: 0, kind: 'face', index: bottom }], [IDENTITY])
    expect(result.entities[0]).toMatchObject({ shape: 'plane', area: expect.closeTo(100, 6) })
    expect(result.distance).toBeCloseTo(10, 6)
    expect(result.angle).toBeCloseTo(0, 6)
  })
})
