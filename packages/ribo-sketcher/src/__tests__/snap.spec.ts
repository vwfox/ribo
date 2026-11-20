import { describe, expect, it } from 'vitest'
import type { DocumentService, Notifier } from 'ribo-contracts'
import { ConstraintKind, RiboFactory, isGeometricConstraint } from 'ribo-model'
import { SketchEditor } from '../SketchEditor'

/** An editor on a fresh sketch; the document only has to let constraints be added */
function editor() {
  const sketch = RiboFactory.eINSTANCE.createSketch()
  return new SketchEditor(sketch, { solveSketch: () => undefined } as unknown as DocumentService, {} as Notifier)
}

/** A rectangle from (x0, y0) to (x1, y1) */
function rectangle(e: SketchEditor, x0: number, y0: number, x1: number, y1: number) {
  const corners = [e.point([x0, y0]), e.point([x1, y0]), e.point([x1, y1]), e.point([x0, y1])]
  corners.forEach((p, i) => e.line(p, corners[(i + 1) % 4]!))
  return corners
}

describe('snapping', () => {
  it('snaps to where two lines cross, and ties a point made there to both', () => {
    const e = editor()
    const a = e.line(e.point([-10, 0]), e.point([10, 0]))
    const b = e.line(e.point([0, -10]), e.point([0, 10]), true)
    const snap = e.snap([0.3, -0.2], 1)
    expect(snap.kind).toBe('intersection')
    expect(snap.at).toEqual([0, 0])
    const point = e.resolve(snap)
    // Model objects are compared by identity: they reference each other in circles
    const ties = e.sketch.constraints.toArray().filter((c) => isGeometricConstraint(c) && c.points.toArray().includes(point))
    expect(ties).toHaveLength(2)
    expect(ties[0]!.curves.toArray()[0] === a && ties[1]!.curves.toArray()[0] === b).toBe(true)
  })

  it('snaps to where a line crosses a circle', () => {
    const e = editor()
    e.line(e.point([-10, 0]), e.point([10, 0]))
    e.circle(e.point([0, 0]), 5)
    const snap = e.snap([4.6, 0.3], 1)
    expect(snap.kind).toBe('intersection')
    expect(snap.at[0]).toBeCloseTo(5, 9)
    expect(snap.at[1]).toBeCloseTo(0, 9)
  })

  it('prefers an existing point to a crossing', () => {
    const e = editor()
    const corner = e.point([0, 0])
    e.line(corner, e.point([10, 0]))
    e.line(corner, e.point([0, 10]))
    const snap = e.snap([0.2, 0.2], 1)
    expect(snap.kind === 'point' && snap.point === corner).toBe(true)
  })
})

describe('lining up', () => {
  it('lines up level with a corner of another rectangle and stays so', () => {
    const e = editor()
    const [, , topRight] = rectangle(e, 0, 0, 10, 10)
    const snap = e.snap([25, 10.4], 1)
    expect(snap.kind).toBe('align')
    expect(snap.at).toEqual([25, 10])
    const point = e.resolve(snap)
    const level = e.sketch.constraints.toArray().find((c) => isGeometricConstraint(c) && c.kind === ConstraintKind.Horizontal && c.points.toArray().includes(point))
    expect(level!.points.toArray().some((p) => p === topRight)).toBe(true)
  })

  it('takes the crossing of two guides: level with one point, above another', () => {
    const e = editor()
    rectangle(e, 0, 0, 10, 10)
    e.point([30, 40])
    const snap = e.snap([29.6, 9.7], 1)
    expect(snap.kind === 'align' && snap.guides.length).toBe(2)
    expect(snap.at[0]).toBeCloseTo(30, 9)
    expect(snap.at[1]).toBeCloseTo(10, 9)
  })

  it('carries a slanted line on past its end', () => {
    const e = editor()
    e.line(e.point([0, 0]), e.point([10, 10]))
    const snap = e.snap([20.5, 19.6], 1)
    expect(snap.kind === 'align' && snap.guides[0]!.kind).toBe('extension')
    expect(snap.at[0]).toBeCloseTo(20.05, 9)
    expect(snap.at[1]).toBeCloseTo(20.05, 9)
  })

  it('takes where a guide meets a curve before the curve alone', () => {
    const e = editor()
    rectangle(e, 0, 0, 10, 10)
    e.line(e.point([30, -20]), e.point([30, 20]))
    const snap = e.snap([30.2, 9.6], 1)
    expect(snap.kind === 'align' && snap.curve !== undefined).toBe(true)
    expect(snap.at[0]).toBeCloseTo(30, 9)
    expect(snap.at[1]).toBeCloseTo(10, 9)
  })

  it('ignores the points being placed', () => {
    const e = editor()
    const moving = e.point([0, 0])
    expect(e.snap([20, 0.3], 1, new Set([moving])).kind).toBe('free')
  })
})
