/**
 * The shadow a body casts onto a plane, straight along the plane's normal,
 * and its outline: what a body looks like seen from the plane, as closed
 * loops in plane coordinates.
 *
 * Only mesh edges where the surface turns from facing the plane to facing
 * away (or is cut off) can lie on the outline. Those are split where they
 * cross in the projection; a piece is part of the outline when the shadow
 * lies on one side of it only.
 */

import type { Vec2, Vec3 } from 'ribo-contracts/geometry'

/** Corners closer than this are one vertex, mm */
const WELD_MM = 1e-5
/** Projected triangles smaller than this stand edge-on to the plane, mm² */
const EDGE_ON_AREA = 1e-9
/** A point this close to a segment lies on it, mm */
const ON_SEGMENT_MM = 1e-6
/** How far beside an outline piece the shadow is probed, mm */
const PROBE_MM = 1e-4

export class Shadow {
  /** Welded corners in plane coordinates */
  private readonly points: Vec2[] = []
  /** Corner indexes, three per triangle that does not stand edge-on */
  private readonly triangles: number[] = []
  /** Mesh edges that can lie on the outline, as corner index pairs */
  private readonly candidates: [number, number][] = []
  private readonly grid: TriangleGrid
  private loops: Vec2[][] | undefined

  /**
   * @param vertices xyz triples
   * @param triangles three vertex indexes per triangle
   * @param toPlane a point in plane coordinates: in the plane, then the height above it
   */
  constructor(vertices: ArrayLike<number>, triangles: ArrayLike<number>, toPlane: (p: Vec3) => Vec3) {
    // Weld in 3D: two corners that only happen to project onto each other stay apart
    const index = new Map<string, number>()
    const corner = (v: number) => {
      const [u, w, h] = toPlane([vertices[v * 3]!, vertices[v * 3 + 1]!, vertices[v * 3 + 2]!])
      const key = `${Math.round(u / WELD_MM)},${Math.round(w / WELD_MM)},${Math.round(h / WELD_MM)}`
      let i = index.get(key)
      if (i === undefined) {
        i = this.points.length
        index.set(key, i)
        this.points.push([u, w])
      }
      return i
    }
    // Which way each triangle faces the plane, by the sign of its projected area, per edge
    const facings = new Map<string, number[]>()
    const edgeKey = (a: number, b: number) => (a < b ? `${a},${b}` : `${b},${a}`)
    for (let t = 0; t + 2 < triangles.length; t += 3) {
      const a = corner(triangles[t]!)
      const b = corner(triangles[t + 1]!)
      const c = corner(triangles[t + 2]!)
      if (a === b || b === c || a === c) continue
      const area = cross(this.points[a]!, this.points[b]!, this.points[c]!) / 2
      const facing = Math.abs(area) < EDGE_ON_AREA ? 0 : Math.sign(area)
      if (facing !== 0) this.triangles.push(a, b, c)
      for (const [p, q] of [[a, b], [b, c], [c, a]] as const) {
        const key = edgeKey(p, q)
        const list = facings.get(key)
        if (list) list.push(facing)
        else facings.set(key, [facing])
      }
    }
    for (const [key, list] of facings) {
      // Between two triangles facing the same way, the shadow goes on across the edge
      const fold = list.length !== 2 || list[0] === 0 || list[0] !== list[1]
      if (!fold) continue
      const [a, b] = key.split(',').map(Number) as [number, number]
      if (dist(this.points[a]!, this.points[b]!) > ON_SEGMENT_MM) this.candidates.push([a, b])
    }
    this.grid = new TriangleGrid(this.points, this.triangles)
  }

  /** Whether the point lies in the shadow */
  covers(p: Vec2): boolean {
    return this.grid.covers(p)
  }

  /** The outline as closed loops: outer ones counter-clockwise, holes clockwise */
  outline(): Vec2[][] {
    this.loops ??= this.trace()
    return this.loops
  }

  private trace(): Vec2[][] {
    const segments = splitAtCrossings(this.candidates.map(([a, b]) => [this.points[a]!, this.points[b]!]))
    // Keep the pieces with shadow on one side only, turned so it lies on their left
    const pieces: [Vec2, Vec2][] = []
    for (const [a, b] of segments) {
      const length = dist(a, b)
      if (length < ON_SEGMENT_MM) continue
      const middle: Vec2 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
      const left: Vec2 = [(-(b[1] - a[1]) / length) * PROBE_MM, ((b[0] - a[0]) / length) * PROBE_MM]
      const onLeft = this.covers([middle[0] + left[0], middle[1] + left[1]])
      const onRight = this.covers([middle[0] - left[0], middle[1] - left[1]])
      if (onLeft && !onRight) pieces.push([a, b])
      else if (onRight && !onLeft) pieces.push([b, a])
    }
    return chainLoops(pieces)
  }
}

// ------------------------------------------------------------------ helpers

const cross = (a: Vec2, b: Vec2, c: Vec2) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
const dist = (a: Vec2, b: Vec2) => Math.hypot(a[0] - b[0], a[1] - b[1])
const pointKey = (p: Vec2) => `${Math.round(p[0] / ON_SEGMENT_MM)},${Math.round(p[1] / ON_SEGMENT_MM)}`

/** A uniform grid over the triangles, for point-in-shadow tests */
class TriangleGrid {
  private readonly cells = new Map<number, number[]>()
  private readonly min: Vec2 = [Infinity, Infinity]
  private readonly size: number
  private readonly columns: number

  constructor(
    private readonly points: Vec2[],
    private readonly triangles: number[],
  ) {
    const max: Vec2 = [-Infinity, -Infinity]
    for (const p of points) {
      this.min[0] = Math.min(this.min[0], p[0])
      this.min[1] = Math.min(this.min[1], p[1])
      max[0] = Math.max(max[0], p[0])
      max[1] = Math.max(max[1], p[1])
    }
    const count = triangles.length / 3
    const extent = Math.max(max[0] - this.min[0], max[1] - this.min[1], 1e-6)
    this.columns = Math.max(1, Math.min(512, Math.ceil(Math.sqrt(count))))
    this.size = extent / this.columns + 1e-9
    for (let t = 0; t < count; t++) {
      const corners = [points[triangles[t * 3]!]!, points[triangles[t * 3 + 1]!]!, points[triangles[t * 3 + 2]!]!]
      const [i0, j0] = this.cell([Math.min(...corners.map((c) => c[0])), Math.min(...corners.map((c) => c[1]))])
      const [i1, j1] = this.cell([Math.max(...corners.map((c) => c[0])), Math.max(...corners.map((c) => c[1]))])
      for (let i = i0; i <= i1; i++) {
        for (let j = j0; j <= j1; j++) {
          const key = j * (this.columns + 1) + i
          const list = this.cells.get(key)
          if (list) list.push(t)
          else this.cells.set(key, [t])
        }
      }
    }
  }

  private cell(p: Vec2): [number, number] {
    const clamp = (value: number) => Math.max(0, Math.min(this.columns, Math.floor(value)))
    return [clamp((p[0] - this.min[0]) / this.size), clamp((p[1] - this.min[1]) / this.size)]
  }

  covers(p: Vec2): boolean {
    const [i, j] = this.cell(p)
    for (const t of this.cells.get(j * (this.columns + 1) + i) ?? []) {
      const a = this.points[this.triangles[t * 3]!]!
      const b = this.points[this.triangles[t * 3 + 1]!]!
      const c = this.points[this.triangles[t * 3 + 2]!]!
      const d1 = cross(a, b, p)
      const d2 = cross(b, c, p)
      const d3 = cross(c, a, p)
      if ((d1 >= 0 && d2 >= 0 && d3 >= 0) || (d1 <= 0 && d2 <= 0 && d3 <= 0)) return true
    }
    return false
  }
}

/**
 * Splits segments where they cross or touch each other, so pieces only meet
 * at their ends. Overlapping pieces come out once.
 */
function splitAtCrossings(segments: [Vec2, Vec2][]): [Vec2, Vec2][] {
  const cuts: Vec2[][] = segments.map(() => [])
  // Pairs that may meet, from a grid over the segments' boxes
  const all = segments.flat()
  const minX = Math.min(...all.map((p) => p[0]))
  const minY = Math.min(...all.map((p) => p[1]))
  const extent = Math.max(Math.max(...all.map((p) => p[0])) - minX, Math.max(...all.map((p) => p[1])) - minY, 1e-6)
  const columns = Math.max(1, Math.min(256, Math.ceil(Math.sqrt(segments.length))))
  const size = extent / columns + 1e-9
  const cell = (value: number, min: number) => Math.max(0, Math.min(columns, Math.floor((value - min) / size)))
  const cells = new Map<number, number[]>()
  segments.forEach(([a, b], s) => {
    for (let i = cell(Math.min(a[0], b[0]) - ON_SEGMENT_MM, minX); i <= cell(Math.max(a[0], b[0]) + ON_SEGMENT_MM, minX); i++) {
      for (let j = cell(Math.min(a[1], b[1]) - ON_SEGMENT_MM, minY); j <= cell(Math.max(a[1], b[1]) + ON_SEGMENT_MM, minY); j++) {
        const key = j * (columns + 1) + i
        const list = cells.get(key)
        if (list) list.push(s)
        else cells.set(key, [s])
      }
    }
  })
  const checked = new Set<number>()
  for (const list of cells.values()) {
    for (let x = 0; x < list.length; x++) {
      for (let y = x + 1; y < list.length; y++) {
        const s = Math.min(list[x]!, list[y]!)
        const t = Math.max(list[x]!, list[y]!)
        const pair = s * segments.length + t
        if (checked.has(pair)) continue
        checked.add(pair)
        meet(segments[s]!, segments[t]!, cuts[s]!, cuts[t]!)
      }
    }
  }

  const seen = new Set<string>()
  const pieces: [Vec2, Vec2][] = []
  segments.forEach(([a, b], s) => {
    const along = (p: Vec2) => (p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])
    const points = [a, ...cuts[s]!.sort((p, q) => along(p) - along(q)), b]
    for (let i = 1; i < points.length; i++) {
      const p = points[i - 1]!
      const q = points[i]!
      if (dist(p, q) < ON_SEGMENT_MM) continue
      const key = [pointKey(p), pointKey(q)].sort().join('|')
      if (seen.has(key)) continue
      seen.add(key)
      pieces.push([p, q])
    }
  })
  return pieces
}

/** Where two segments meet: proper crossings and ends lying on the other segment */
function meet([a, b]: [Vec2, Vec2], [c, d]: [Vec2, Vec2], cutsAB: Vec2[], cutsCD: Vec2[]) {
  const onSegment = (p: Vec2, [s, e]: [Vec2, Vec2]) => {
    const length = dist(s, e)
    if (Math.abs(cross(s, e, p)) / length > ON_SEGMENT_MM) return false
    const t = ((p[0] - s[0]) * (e[0] - s[0]) + (p[1] - s[1]) * (e[1] - s[1])) / (length * length)
    return t > ON_SEGMENT_MM / length && t < 1 - ON_SEGMENT_MM / length
  }
  // Ends touching or overlapping the other segment
  for (const p of [c, d]) if (onSegment(p, [a, b])) cutsAB.push(p)
  for (const p of [a, b]) if (onSegment(p, [c, d])) cutsCD.push(p)
  // A proper crossing; one point, shared by both, so the pieces meet exactly
  const d1 = cross(a, b, c)
  const d2 = cross(a, b, d)
  const d3 = cross(c, d, a)
  const d4 = cross(c, d, b)
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    const t = d3 / (d3 - d4)
    const p: Vec2 = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
    if (dist(p, a) > ON_SEGMENT_MM && dist(p, b) > ON_SEGMENT_MM) cutsAB.push(p)
    if (dist(p, c) > ON_SEGMENT_MM && dist(p, d) > ON_SEGMENT_MM) cutsCD.push(p)
  }
}

/** Joins directed pieces end to start into closed loops */
function chainLoops(pieces: [Vec2, Vec2][]): Vec2[][] {
  const outgoing = new Map<string, number[]>()
  pieces.forEach(([a], i) => {
    const key = pointKey(a)
    const list = outgoing.get(key)
    if (list) list.push(i)
    else outgoing.set(key, [i])
  })
  const used = new Uint8Array(pieces.length)
  const loops: Vec2[][] = []
  for (let start = 0; start < pieces.length; start++) {
    if (used[start]) continue
    const loop: Vec2[] = []
    let current = start
    while (!used[current]) {
      used[current] = 1
      const [a, b] = pieces[current]!
      loop.push(a)
      const next = (outgoing.get(pointKey(b)) ?? []).find((i) => !used[i])
      if (next === undefined) break
      current = next
    }
    if (loop.length >= 3) loops.push(dropStraightCorners(loop))
  }
  return loops
}

/** Leaves out corners where the loop goes straight on */
function dropStraightCorners(loop: Vec2[]): Vec2[] {
  const result = loop.filter((p, i) => {
    const before = loop[(i + loop.length - 1) % loop.length]!
    const after = loop[(i + 1) % loop.length]!
    const along = (after[0] - before[0]) * (p[0] - before[0]) + (after[1] - before[1]) * (p[1] - before[1])
    return Math.abs(cross(before, after, p)) / Math.max(dist(before, after), 1e-12) > ON_SEGMENT_MM || along <= 0
  })
  return result.length >= 3 ? result : loop
}
