// @vitest-environment node
// OpenCascade runs in node here; the kernel worker is not needed to build a plan
import { beforeAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { measureVolume, setOC } from 'replicad'
import type { PlannedFeature } from 'ribo-contracts/geometry'
import { encodeMesh, weldTriangles, type TriangleMesh } from 'ribo-geometry'
import { buildDesign, exportBodies } from '../build'

const require = createRequire(import.meta.url)

function box(s: number, [x0, y0, z0]: number[] = [0, 0, 0]): TriangleMesh {
  const P = (x: number, y: number, z: number) => [x0! + x * s, y0! + y * s, z0! + z * s]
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

/** A cylinder standing on the xy plane, as 64 facets */
function cylinder(r: number, h: number, [cx, cy]: number[]): TriangleMesh {
  const n = 64
  const corners: number[] = []
  const p = (a: number, z: number) => [cx! + r * Math.cos(a), cy! + r * Math.sin(a), z]
  for (let i = 0; i < n; i++) {
    const a0 = (2 * Math.PI * i) / n
    const a1 = (2 * Math.PI * (i + 1)) / n
    corners.push(...p(a0, 0), ...p(a1, h), ...p(a1, 0), ...p(a0, 0), ...p(a0, h), ...p(a1, h))
    corners.push(cx!, cy!, 0, ...p(a1, 0), ...p(a0, 0), cx!, cy!, h, ...p(a0, h), ...p(a1, h))
  }
  return weldTriangles(corners)
}

const meshFeature = (index: number, mesh: TriangleMesh, extra: Partial<Extract<PlannedFeature, { kind: 'mesh' }>> = {}): PlannedFeature => ({
  kind: 'mesh',
  index,
  component: 0,
  mesh: encodeMesh(mesh),
  scale: 1,
  mode: 'solid',
  operation: 'NewBody',
  ...extra,
})

beforeAll(async () => {
  const init = (await import('replicad-opencascadejs')).default as unknown as (options: object) => Promise<unknown>
  setOC((await init({ wasmBinary: readFileSync(require.resolve('replicad-opencascadejs/wasm')) })) as never)
}, 60_000)

describe('imported meshes', () => {
  it('turns a closed mesh into a solid with merged flat faces', () => {
    const { bodies, problems } = buildDesign({ features: [meshFeature(0, box(20))] })
    expect(problems).toEqual([])
    expect(bodies).toHaveLength(1)
    expect(measureVolume(bodies[0]!)).toBeCloseTo(8000, 0)
    expect(bodies[0]!.faces).toHaveLength(6)
    expect(bodies[0]!.edges).toHaveLength(12)
  })

  it('turns an inside-out mesh the right way round', () => {
    const mesh = box(10)
    const flipped = { vertices: mesh.vertices, triangles: mesh.triangles.map((v, i, all) => (i % 3 === 1 ? all[i + 1]! : i % 3 === 2 ? all[i - 1]! : v)) }
    const { bodies } = buildDesign({ features: [meshFeature(0, flipped)] })
    expect(measureVolume(bodies[0]!)).toBeCloseTo(1000, 0)
  })

  it('cuts one imported mesh with another', () => {
    const { bodies, problems } = buildDesign({
      features: [meshFeature(0, box(20)), meshFeature(1, cylinder(5, 40, [10, 10]), { operation: 'Cut' })],
    })
    expect(problems).toEqual([])
    const hole = 64 * 0.5 * 25 * Math.sin((2 * Math.PI) / 64) * 20
    expect(measureVolume(bodies[0]!)).toBeCloseTo(8000 - hole, 0)
  })

  it('scales', () => {
    const { bodies } = buildDesign({ features: [meshFeature(0, box(1), { scale: 25.4 })] })
    expect(measureVolume(bodies[0]!)).toBeCloseTo(25.4 ** 3, 0)
  })

  it('reports an open mesh instead of building it', () => {
    const mesh = box(10)
    const open = { vertices: mesh.vertices, triangles: mesh.triangles.slice(0, -3) }
    const { bodies, problems } = buildDesign({ features: [meshFeature(0, open)] })
    expect(bodies).toHaveLength(0)
    expect(problems[0]!.message).toMatch(/nicht geschlossen \(3 offene Kanten\)/)
  })

  it('keeps references out of the geometry but exports them', async () => {
    const built = buildDesign({ features: [meshFeature(0, box(10)), meshFeature(1, box(5, [20, 0, 0]), { mode: 'reference' })] })
    expect(built.bodies).toHaveLength(1)
    expect(built.references).toHaveLength(1)
    const stl = await exportBodies(built.bodies, 'stl', 'x', built.references.map((r) => r.mesh)).arrayBuffer()
    const triangles = new DataView(stl).getUint32(80, true)
    expect(triangles).toBeGreaterThanOrEqual(24)
    expect(() => exportBodies([], 'step', 'x', [built.references[0]!.mesh])).toThrow(/STEP/)
  })
})
