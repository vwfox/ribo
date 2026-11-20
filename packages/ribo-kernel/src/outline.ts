/**
 * The exact outline of a body seen along a plane's normal: what its shadow on
 * the plane looks like, as lines and arcs of the real geometry.
 *
 * Hidden line removal projects all edges and silhouettes of the body onto the
 * plane; general fuse splits them where they cross. A piece belongs to the
 * outline when the body lies behind the plane on one side of it only - tested
 * exactly, with a line along the normal just beside the piece.
 */

import { cast, getOC, makeLine, makeProjectedEdges, measureDistanceBetween, ProjectionCamera, type Edge, type Shape3D } from 'replicad'
import type { Frame, ProjectedCurve, Vec2 } from 'ribo-contracts/geometry'

type Vec3 = [number, number, number]

/** How far beside a piece the body is looked for, mm */
const PROBE_MM = 0.01
/** Closer than this, the probe line touches the body, mm */
const TOUCH_MM = 1e-4
/** Points closer than this are the same, mm */
const SAME_MM = 1e-6
/**
 * Beyond this many projected edges splitting them overruns OpenCascade's
 * memory; such bodies are faceted meshes, outlined from their triangles
 */
export const OUTLINE_EDGE_LIMIT = 2000
/** Points a curve that is neither line nor circle is sampled at */
const SAMPLES = 48

const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s]
const dist = (a: Vec2, b: Vec2) => Math.hypot(a[0] - b[0], a[1] - b[1])

export function outlineOf(body: Shape3D, frame: Frame): ProjectedCurve[] {
  // Projector coordinates are frame coordinates: x along frame.x, y along normal × x = frame.y
  const camera = new ProjectionCamera(frame.origin, frame.normal, frame.x)
  const { visible, hidden } = makeProjectedEdges(body, camera, true)
  camera.delete()
  const projected = [...visible, ...hidden]
  if (projected.length > OUTLINE_EDGE_LIMIT) {
    for (const edge of projected) edge.delete()
    throw new Error(`Der Körper hat zu viele Kanten (${projected.length}) für den exakten Umriss`)
  }
  const pieces = splitEdges(projected)

  const [[minX, minY, minZ], [maxX, maxY, maxZ]] = body.boundingBox.bounds
  const reach = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) + Math.hypot(...frame.origin.map((c, i) => c - [minX, minY, minZ][i]!)) + 1
  /** Whether the line along the normal through this frame point meets the body */
  const behind = ([u, v]: Vec2) => {
    const at = add(frame.origin, add(scale(frame.x, u), scale(frame.y, v)))
    const probe = makeLine(add(at, scale(frame.normal, -reach)), add(at, scale(frame.normal, reach)))
    try {
      return measureDistanceBetween(probe, body) < TOUCH_MM
    } finally {
      probe.delete()
    }
  }

  const curves: ProjectedCurve[] = []
  try {
    for (const piece of pieces) {
      const middle = piece.pointAt(0.5)
      const tangent = piece.tangentAt(0.5)
      const m: Vec2 = [middle.x, middle.y]
      const t: Vec2 = [tangent.x, tangent.y]
      middle.delete()
      tangent.delete()
      const length = Math.hypot(t[0], t[1])
      if (length < 1e-12) continue
      const side: Vec2 = [(-t[1] / length) * PROBE_MM, (t[0] / length) * PROBE_MM]
      const left = behind([m[0] + side[0], m[1] + side[1]])
      const right = behind([m[0] - side[0], m[1] - side[1]])
      if (left !== right) {
        const curve = curveOf(piece)
        if (curve) curves.push(curve)
      }
    }
  } finally {
    for (const piece of pieces) piece.delete()
  }
  return mergeCurves(curves)
}

/** All edges split where they cross or touch each other, overlaps merged */
function splitEdges(edges: Edge[]): Edge[] {
  if (edges.length === 0) return []
  const oc = getOC()
  const list = new oc.NCollection_List_TopoDS_Shape()
  const builder = new oc.BRepAlgoAPI_BuilderAlgo()
  const progress = new oc.Message_ProgressRange()
  try {
    for (const edge of edges) list.Append(edge.wrapped)
    builder.SetArguments(list)
    builder.Build(progress)
    if (!builder.IsDone()) throw new Error('Die projizierten Kanten ließen sich nicht schneiden')
    const result = cast(builder.Shape())
    const split = result.edges
    result.delete()
    return split
  } finally {
    progress.delete()
    builder.delete()
    list.delete()
    for (const edge of edges) edge.delete()
  }
}

/** A projected edge as a sketch curve; it lies in the projector's xy plane */
function curveOf(edge: Edge): ProjectedCurve | undefined {
  const point = (position: number): Vec2 => {
    const p = edge.pointAt(position)
    const result: Vec2 = [p.x, p.y]
    p.delete()
    return result
  }
  const from = point(0)
  const to = point(1)
  const type = edge.geomType
  if (type === 'LINE') return dist(from, to) < SAME_MM ? undefined : { kind: 'line', from, to }
  if (type === 'CIRCLE') {
    const oc = getOC()
    const adaptor = new oc.BRepAdaptor_Curve(edge.wrapped)
    const circle = adaptor.Circle()
    const location = circle.Location()
    const center: Vec2 = [location.X(), location.Y()]
    const radius = circle.Radius()
    location.delete()
    circle.delete()
    adaptor.delete()
    if (dist(from, to) < SAME_MM) return { kind: 'circle', center, radius }
    // Through the middle: which way round the arc runs from start to end
    const middle = point(0.5)
    const turn = (middle[0] - from[0]) * (to[1] - middle[1]) - (middle[1] - from[1]) * (to[0] - middle[0])
    return turn > 0 ? { kind: 'arc', center, from, to } : { kind: 'arc', center, from: to, to: from }
  }
  const points = Array.from({ length: SAMPLES + 1 }, (_, i) => point(i / SAMPLES))
  return { kind: 'polyline', points }
}

/**
 * Joins pieces that general fuse cut apart but that continue one another:
 * lines on one line and arcs on one circle, meeting at a point no other
 * piece goes through.
 */
export function mergeCurves(curves: ProjectedCurve[]): ProjectedCurve[] {
  const key = (p: Vec2) => `${Math.round(p[0] / 1e-5)},${Math.round(p[1] / 1e-5)}`
  const ends = (c: ProjectedCurve): Vec2[] =>
    c.kind === 'circle' ? [] : c.kind === 'polyline' ? [c.points[0]!, c.points[c.points.length - 1]!] : [c.from, c.to]
  let merged = true
  let list = [...curves]
  while (merged) {
    merged = false
    const degree = new Map<string, number>()
    for (const c of list) for (const p of ends(c)) degree.set(key(p), (degree.get(key(p)) ?? 0) + 1)
    outer: for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const joined = join(list[i]!, list[j]!, (p) => degree.get(key(p)) === 2)
        if (joined) {
          list = [...list.slice(0, i), joined, ...list.slice(i + 1, j), ...list.slice(j + 1)]
          merged = true
          break outer
        }
      }
    }
  }
  return list
}

function join(a: ProjectedCurve, b: ProjectedCurve, free: (p: Vec2) => boolean): ProjectedCurve | undefined {
  const same = (p: Vec2, q: Vec2) => dist(p, q) < 1e-5
  if (a.kind === 'line' && b.kind === 'line') {
    for (const [p, q, r, s] of [
      [a.from, a.to, b.from, b.to],
      [a.from, a.to, b.to, b.from],
      [a.to, a.from, b.from, b.to],
      [a.to, a.from, b.to, b.from],
    ] as [Vec2, Vec2, Vec2, Vec2][]) {
      // q meets r; p-q and r-s on one line
      if (!same(q, r) || !free(q)) continue
      const cross = (q[0] - p[0]) * (s[1] - r[1]) - (q[1] - p[1]) * (s[0] - r[0])
      const dot = (q[0] - p[0]) * (s[0] - r[0]) + (q[1] - p[1]) * (s[1] - r[1])
      if (Math.abs(cross) <= 1e-9 * dist(p, q) * dist(r, s) && dot > 0) return { kind: 'line', from: p, to: s }
    }
  }
  if (a.kind === 'arc' && b.kind === 'arc' && same(a.center, b.center) && Math.abs(dist(a.center, a.from) - dist(b.center, b.from)) < 1e-5) {
    // Both run counter-clockwise: one's end is the other's start
    if (same(a.to, b.from) && free(a.to)) return same(b.to, a.from) ? { kind: 'circle', center: a.center, radius: dist(a.center, a.from) } : { kind: 'arc', center: a.center, from: a.from, to: b.to }
    if (same(b.to, a.from) && free(a.from)) return { kind: 'arc', center: a.center, from: b.from, to: a.to }
  }
  return undefined
}
