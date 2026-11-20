import { describe, expect, it } from 'vitest'
import { checkMesh, decodeMesh, encodeMesh, flipMesh, meshDisplayBody, meshVolume, splitParts, weldTriangles, type TriangleMesh } from '../index'

/** A box from (x0,y0,z0) with size s, as loose outward-facing triangles */
export function boxCorners(s = 10, [x0, y0, z0] = [0, 0, 0]): number[] {
  const p = (x: number, y: number, z: number) => [x0 + x * s, y0 + y * s, z0 + z * s]
  const quads = [
    [p(0, 0, 0), p(0, 1, 0), p(1, 1, 0), p(1, 0, 0)],
    [p(0, 0, 1), p(1, 0, 1), p(1, 1, 1), p(0, 1, 1)],
    [p(0, 0, 0), p(1, 0, 0), p(1, 0, 1), p(0, 0, 1)],
    [p(0, 1, 0), p(0, 1, 1), p(1, 1, 1), p(1, 1, 0)],
    [p(0, 0, 0), p(0, 0, 1), p(0, 1, 1), p(0, 1, 0)],
    [p(1, 0, 0), p(1, 1, 0), p(1, 1, 1), p(1, 0, 1)],
  ]
  return quads.flatMap(([a, b, c, d]) => [...a!, ...b!, ...c!, ...a!, ...c!, ...d!])
}

const box = (s = 10, at: [number, number, number] = [0, 0, 0]): TriangleMesh => weldTriangles(boxCorners(s, at))

describe('meshes', () => {
  it('welds loose triangles into a closed mesh', () => {
    const mesh = box()
    expect(mesh.vertices.length / 3).toBe(8)
    expect(mesh.triangles.length / 3).toBe(12)
    expect(checkMesh(mesh)).toEqual({ closed: true, openEdges: 0, branchingEdges: 0, parts: 1 })
  })

  it('finds holes and separate pieces', () => {
    const open = weldTriangles(boxCorners().slice(0, -18))
    expect(checkMesh(open).closed).toBe(false)
    expect(checkMesh(open).openEdges).toBe(4)
    const two = weldTriangles([...boxCorners(), ...boxCorners(5, [20, 0, 0])])
    expect(splitParts(two)).toHaveLength(2)
    expect(splitParts(two)[1]!.vertices.length / 3).toBe(8)
  })

  it('measures the volume, negative when inside out', () => {
    expect(meshVolume(box())).toBeCloseTo(1000)
    expect(meshVolume(flipMesh(box()))).toBeCloseTo(-1000)
  })

  it('stores and restores a mesh', () => {
    const mesh = box(12.5, [1, 2, 3])
    const back = decodeMesh(encodeMesh(mesh))
    expect(Array.from(back.vertices)).toEqual(Array.from(mesh.vertices))
    expect(Array.from(back.triangles)).toEqual(Array.from(mesh.triangles))
    expect(() => decodeMesh('kaputt')).toThrow(/beschädigt/)
  })

  it('shows a box as six flat faces with twelve edges', () => {
    const body = meshDisplayBody(box(), 2)
    expect(body.faces).toHaveLength(6)
    expect(body.faces.every((f) => f.plane)).toBe(true)
    expect(body.edgeGroups).toHaveLength(12)
    expect(body.volume).toBeCloseTo(1000)
    expect(body.component).toBe(2)
    expect(body.bounds).toEqual([0, 0, 0, 10, 10, 10])
  })
})
