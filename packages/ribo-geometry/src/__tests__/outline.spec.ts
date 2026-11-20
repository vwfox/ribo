import { describe, expect, it } from 'vitest'
import type { Vec2, Vec3 } from 'ribo-contracts/geometry'
import { mergeMeshes, Shadow, weldTriangles, type TriangleMesh } from '../index'

/** An axis-aligned box from `min` to `max`, outward-facing */
function box(min: Vec3, max: Vec3): TriangleMesh {
  const P = (x: number, y: number, z: number) => [x ? max[0] : min[0], y ? max[1] : min[1], z ? max[2] : min[2]]
  const quads = [
    [P(0, 0, 0), P(0, 1, 0), P(1, 1, 0), P(1, 0, 0)],
    [P(0, 0, 1), P(1, 0, 1), P(1, 1, 1), P(0, 1, 1)],
    [P(0, 0, 0), P(1, 0, 0), P(1, 0, 1), P(0, 0, 1)],
    [P(0, 1, 0), P(0, 1, 1), P(1, 1, 1), P(1, 1, 0)],
    [P(0, 0, 0), P(0, 0, 1), P(0, 1, 1), P(0, 1, 0)],
    [P(1, 0, 0), P(1, 1, 0), P(1, 1, 1), P(1, 0, 1)],
  ]
  return weldTriangles(quads.flatMap(([a, b, c, d]) => [...a!, ...b!, ...c!, ...a!, ...c!, ...d!]))
}

/** A tube or cylinder standing on z = 0 */
function tube(outer: number, inner: number, h: number, n = 48): TriangleMesh {
  const corners: number[] = []
  const p = (r: number, i: number, z: number) => [r * Math.cos((2 * Math.PI * i) / n), r * Math.sin((2 * Math.PI * i) / n), z]
  for (let i = 0; i < n; i++) {
    corners.push(...p(outer, i, 0), ...p(outer, i + 1, h), ...p(outer, i + 1, 0), ...p(outer, i, 0), ...p(outer, i, h), ...p(outer, i + 1, h))
    if (inner > 0) {
      corners.push(...p(inner, i, 0), ...p(inner, i + 1, 0), ...p(inner, i + 1, h), ...p(inner, i, 0), ...p(inner, i + 1, h), ...p(inner, i, h))
      corners.push(...p(inner, i, h), ...p(inner, i + 1, h), ...p(outer, i + 1, h), ...p(inner, i, h), ...p(outer, i + 1, h), ...p(outer, i, h))
      corners.push(...p(inner, i, 0), ...p(outer, i + 1, 0), ...p(inner, i + 1, 0), ...p(inner, i, 0), ...p(outer, i, 0), ...p(outer, i + 1, 0))
    } else {
      corners.push(0, 0, 0, ...p(outer, i + 1, 0), ...p(outer, i, 0), 0, 0, h, ...p(outer, i, h), ...p(outer, i + 1, h))
    }
  }
  return weldTriangles(corners)
}

const top = (p: Vec3): Vec3 => p
const front = ([x, y, z]: Vec3): Vec3 => [x, z, -y]
const area = (loop: Vec2[]) => loop.reduce((sum, p, i) => sum + (p[0] * loop[(i + 1) % loop.length]![1] - loop[(i + 1) % loop.length]![0] * p[1]), 0) / 2
const outline = (mesh: TriangleMesh, toPlane = top) => new Shadow(mesh.vertices, mesh.triangles, toPlane).outline()

describe('Shadow', () => {
  it('outlines a box seen from above as its four corners', () => {
    const loops = outline(box([0, 0, 0], [20, 10, 5]))
    expect(loops).toHaveLength(1)
    expect(loops[0]).toHaveLength(4)
    expect(area(loops[0]!)).toBeCloseTo(200)
  })

  it('unites overlapping parts and leaves out what lies inside', () => {
    // A shelf over a base, seen from above: an L, the base's hidden edges gone
    const mesh = mergeMeshes([box([0, 0, 0], [20, 20, 5]), box([10, 10, 10], [30, 30, 15])])
    const loops = outline(mesh)
    expect(loops).toHaveLength(1)
    expect(loops[0]).toHaveLength(8)
    expect(area(loops[0]!)).toBeCloseTo(400 + 400 - 100)
  })

  it('keeps holes as clockwise loops', () => {
    const loops = outline(tube(10, 4, 5))
    expect(loops).toHaveLength(2)
    const [outer, hole] = [...loops].sort((a, b) => area(b) - area(a))
    expect(area(outer!)).toBeGreaterThan(0)
    expect(area(hole!)).toBeLessThan(0)
    expect(outer).toHaveLength(48)
  })

  it('outlines a cylinder seen from the side as a rectangle', () => {
    const loops = outline(tube(10, 0, 30), front)
    expect(loops).toHaveLength(1)
    expect(loops[0]).toHaveLength(4)
    expect(Math.abs(area(loops[0]!))).toBeCloseTo(20 * 30)
  })

  it('knows what lies in the shadow', () => {
    const shadow = new Shadow(box([0, 0, 0], [10, 10, 10]).vertices, box([0, 0, 0], [10, 10, 10]).triangles, top)
    expect(shadow.covers([5, 5])).toBe(true)
    expect(shadow.covers([15, 5])).toBe(false)
  })
})
