import { describe, expect, it } from 'vitest'
import type { Vec2 } from 'ribo-contracts'
import { fitPolyline } from '../project'

const circle = (n: number, r = 5): Vec2[] => Array.from({ length: n + 1 }, (_, i) => [r * Math.cos((2 * Math.PI * i) / n), r * Math.sin((2 * Math.PI * i) / n)])

describe('fitPolyline', () => {
  it('recognises a tessellated circle', () => {
    expect(fitPolyline(circle(36))).toMatchObject({ kind: 'circle', radius: expect.closeTo(5, 6) })
  })

  it('keeps a rectangle a polyline, though its corners lie on a circle', () => {
    const rectangle: Vec2[] = [[0, 0], [4, 0], [4, 2], [0, 2], [0, 0]]
    expect(fitPolyline(rectangle)).toEqual({ kind: 'polyline', points: rectangle })
  })

  it('keeps a coarse polygon a polyline', () => {
    expect(fitPolyline(circle(8))!.kind).toBe('polyline')
  })

  it('recognises a straight edge', () => {
    expect(fitPolyline([[0, 0], [1, 1], [2, 2]])).toEqual({ kind: 'line', from: [0, 0], to: [2, 2] })
  })
})
