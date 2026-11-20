// @vitest-environment node
// OpenCascade runs in node here; the kernel worker is not needed
import { beforeAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { drawCircle, drawRectangle, makeCylinder, setOC, type Shape3D, type Sketch } from 'replicad'
import type { Frame, ProjectedCurve } from 'ribo-contracts/geometry'
import { outlineOf } from '../outline'

const require = createRequire(import.meta.url)

beforeAll(async () => {
  const init = (await import('replicad-opencascadejs')).default as unknown as (options: object) => Promise<unknown>
  setOC((await init({ wasmBinary: readFileSync(require.resolve('replicad-opencascadejs/wasm')) })) as never)
}, 60_000)

const top: Frame = { origin: [0, 0, 0], x: [1, 0, 0], y: [0, 1, 0], normal: [0, 0, 1] }
/** Seen from the front, sketch y along world z */
const front: Frame = { origin: [0, 0, 0], x: [1, 0, 0], y: [0, 0, 1], normal: [0, -1, 0] }

const count = (curves: ProjectedCurve[], kind: ProjectedCurve['kind']) => curves.filter((c) => c.kind === kind).length
const plate = (): Shape3D => (drawRectangle(40, 20).cut(drawCircle(4)).sketchOnPlane('XY') as Sketch).extrude(5) as Shape3D

describe('outlineOf', () => {
  it('outlines a plate with a hole from above as four lines and a circle', () => {
    const curves = outlineOf(plate(), top)
    expect(count(curves, 'line')).toBe(4)
    expect(count(curves, 'circle')).toBe(1)
    const circle = curves.find((c) => c.kind === 'circle')!
    expect(circle).toMatchObject({ center: [expect.closeTo(0, 6), expect.closeTo(0, 6)], radius: expect.closeTo(4, 6) })
    const xs = curves.flatMap((c) => (c.kind === 'line' ? [c.from[0], c.to[0]] : []))
    expect(Math.min(...xs)).toBeCloseTo(-20, 6)
    expect(Math.max(...xs)).toBeCloseTo(20, 6)
  })

  it('outlines the plate from the front as a rectangle, without the hidden hole', () => {
    const curves = outlineOf(plate(), front)
    expect(curves).toHaveLength(4)
    expect(curves.every((c) => c.kind === 'line')).toBe(true)
    const ys = curves.flatMap((c) => (c.kind === 'line' ? [c.from[1], c.to[1]] : []))
    expect(Math.min(...ys)).toBeCloseTo(0, 6)
    expect(Math.max(...ys)).toBeCloseTo(5, 6)
  })

  it('outlines a cylinder from the side by its silhouette', () => {
    const curves = outlineOf(makeCylinder(10, 30, [0, 0, 0], [0, 0, 1]), front)
    expect(curves).toHaveLength(4)
    const xs = curves.flatMap((c) => (c.kind === 'line' ? [c.from[0], c.to[0]] : []))
    expect(Math.min(...xs)).toBeCloseTo(-10, 6)
    expect(Math.max(...xs)).toBeCloseTo(10, 6)
  })

  it('leaves out edges inside the shadow and keeps a rounded corner as an arc', () => {
    const body = (drawRectangle(40, 20).sketchOnPlane('XY') as Sketch).extrude(10) as Shape3D
    const step = body.fuse((drawRectangle(20, 20).translate(20, 0).sketchOnPlane('XY', 10) as Sketch).extrude(5) as Shape3D)
    // The vertical edge at the outer corner (30, 10), on top of the base
    const rounded = step.fillet(3, (e) => e.inDirection('Z').containsPoint([30, 10, 12.5]))
    const curves = outlineOf(rounded, top)
    // From above: one rectangle 40 wide, from x = -20 to 30, its corner at (30, 10) rounded
    expect(count(curves, 'arc')).toBe(1)
    const xs = curves.flatMap((c) => (c.kind === 'circle' ? [] : c.kind === 'polyline' ? [] : [c.from[0], c.to[0]]))
    expect(Math.min(...xs)).toBeCloseTo(-20, 6)
    expect(Math.max(...xs)).toBeCloseTo(30, 6)
    expect(count(curves, 'line')).toBe(4)
  })
})
