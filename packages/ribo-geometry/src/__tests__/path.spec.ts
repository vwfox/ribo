import { describe, expect, it } from 'vitest'
import type { PlanCurve, Vec2 } from 'ribo-contracts/geometry'
import { sketchPath } from '../index'

const line = (from: Vec2, to: Vec2, construction = false): PlanCurve => ({ kind: 'line', from, to, construction })
const circle = (center: Vec2, radius: number): PlanCurve => ({ kind: 'circle', center, radius, construction: false })
const arc = (center: Vec2, radius: number, from: Vec2, to: Vec2): PlanCurve => ({ kind: 'arc', center, radius, from, to, construction: false })

describe('sketchPath', () => {
  it('orders and turns lines into one open chain from a loose end', () => {
    const path = sketchPath([line([10, 0], [10, 10]), line([10, 0], [0, 0]), line([10, 10], [20, 10])])
    expect(path.closed).toBe(false)
    const points = path.segments.map((s) => (s.kind === 'circle' ? undefined : [s.from, s.to]))
    // Either loose end may be the start; the chain must run continuously
    for (let i = 1; i < points.length; i++) expect(points[i]![0]).toEqual(points[i - 1]![1])
    expect(path.segments).toHaveLength(3)
  })

  it('closes a loop', () => {
    const path = sketchPath([line([0, 0], [10, 0]), line([10, 10], [10, 0]), line([10, 10], [0, 0])])
    expect(path.closed).toBe(true)
    expect(path.segments).toHaveLength(3)
  })

  it('flips an arc run backwards to clockwise', () => {
    // The arc runs counter-clockwise from (10,0) to (0,10); the line ends at (0,10), so the arc is walked back
    const path = sketchPath([line([-10, 10], [0, 10]), arc([0, 0], 10, [10, 0], [0, 10])])
    const last = path.segments[1]!
    expect(last.kind).toBe('arc')
    if (last.kind === 'arc') {
      expect(last.from).toEqual([0, 10])
      expect(last.clockwise).toBe(true)
    }
  })

  it('takes a lone circle as a closed path', () => {
    expect(sketchPath([circle([0, 0], 5)])).toEqual({ segments: [{ kind: 'circle', center: [0, 0], radius: 5 }], closed: true })
  })

  it('leaves construction lines out', () => {
    expect(sketchPath([line([0, 0], [10, 0]), line([50, 50], [60, 60], true)]).segments).toHaveLength(1)
  })

  it('rejects branches, separate chains and empty sketches', () => {
    expect(() => sketchPath([line([0, 0], [10, 0]), line([10, 0], [20, 0]), line([10, 0], [10, 10])])).toThrow(/verzweigt/)
    expect(() => sketchPath([line([0, 0], [10, 0]), line([20, 0], [30, 0])])).toThrow(/getrennte/)
    expect(() => sketchPath([line([0, 0], [10, 0]), circle([0, 0], 5)])).toThrow(/Kreis/)
    expect(() => sketchPath([])).toThrow(/keine/)
  })
})
