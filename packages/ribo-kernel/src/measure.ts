/**
 * Measuring picked faces and edges on the exact geometry: what each one is
 * (length, radius, area, direction) and, for two, their shortest distance,
 * angle and centre distance - in assembly coordinates.
 *
 * Imported reference meshes have no B-rep: their picked triangles and
 * segments are turned into shapes for the measure, which for a mesh is its
 * exact geometry.
 */

import { getOC, makeCompound, makeLine, makePolygon, measureArea, type AnyShape, type Edge, type Face, type Shape3D } from 'replicad'
import { IDENTITY, meshDisplayBody } from 'ribo-geometry'
import type { Matrix, MeasuredEntity, MeasurePick, MeasureResult, Vec3 } from 'ribo-contracts/geometry'
import { shownShape, transformed, type BuiltDesign } from './build'

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const distance = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
const unit = (a: Vec3): Vec3 => {
  const length = Math.hypot(...a) || 1
  return [a[0] / length, a[1] / length, a[2] / length]
}

interface Picked {
  shape: AnyShape
  entity: MeasuredEntity
}

export function measure(built: BuiltDesign, picks: MeasurePick[], placements: Matrix[]): MeasureResult {
  const picked: Picked[] = []
  try {
    for (const pick of picks) picked.push(pickedShape(built, pick, placements))
    const result: MeasureResult = { entities: picked.map((p) => p.entity) }
    if (picked.length < 2) return result
    const [a, b] = picked as [Picked, Picked]
    Object.assign(result, shortest(a.shape, b.shape))
    const [da, db] = [a.entity.direction, b.entity.direction]
    if (da && db) {
      const cos = Math.min(1, Math.abs(dot(unit(da), unit(db))))
      let angle = (Math.acos(cos) * 180) / Math.PI
      // A line against a plane: the angle to the plane, not to its normal
      const lineAndPlane = (a.entity.shape === 'line') !== (b.entity.shape === 'line') && [a, b].some((p) => p.entity.shape === 'plane')
      if (lineAndPlane) angle = 90 - angle
      result.angle = angle
    }
    if (a.entity.center && b.entity.center) result.centerDistance = distance(a.entity.center, b.entity.center)
    return result
  } finally {
    for (const p of picked) p.shape.delete()
  }
}

/** The picked face or edge, placed where the assembly puts its body, with what it is */
function pickedShape(built: BuiltDesign, pick: MeasurePick, placements: Matrix[]): Picked {
  const placement = (component: number) => placements[component] ?? IDENTITY
  if (pick.body < built.bodies.length) {
    const own = shownShape(built.bodies[pick.body]!, pick.kind, pick.index)
    if (!own) throw new Error('Die gewählte Fläche oder Kante gibt es nicht mehr')
    const placed = transformed(own as unknown as Shape3D, placement(built.components[pick.body]!)) as unknown as Face | Edge
    own.delete()
    return { shape: placed, entity: describe(placed, pick.kind) }
  }
  // A reference mesh: its faces and edges grouped as they are shown
  const reference = built.references[pick.body - built.bodies.length]
  if (!reference) throw new Error('Den gewählten Körper gibt es nicht mehr')
  const display = meshDisplayBody(reference.mesh, reference.component)
  const m = placement(reference.component)
  const point = (i: number): Vec3 => {
    const [x, y, z] = [display.vertices[i * 3]!, display.vertices[i * 3 + 1]!, display.vertices[i * 3 + 2]!]
    return [m[0]! * x + m[4]! * y + m[8]! * z + m[12]!, m[1]! * x + m[5]! * y + m[9]! * z + m[13]!, m[2]! * x + m[6]! * y + m[10]! * z + m[14]!]
  }
  if (pick.kind === 'edge') {
    const group = display.edgeGroups[pick.index]
    if (!group) throw new Error('Die gewählte Kante gibt es nicht mehr')
    const e = display.edges
    const from = (k: number): Vec3 => {
      const [x, y, z] = [e[group.start + k]!, e[group.start + k + 1]!, e[group.start + k + 2]!]
      return [m[0]! * x + m[4]! * y + m[8]! * z + m[12]!, m[1]! * x + m[5]! * y + m[9]! * z + m[13]!, m[2]! * x + m[6]! * y + m[10]! * z + m[14]!]
    }
    const [a, b] = [from(0), from(3)]
    return { shape: makeLine(a, b), entity: { kind: 'edge', shape: 'line', length: distance(a, b), direction: unit([b[0] - a[0], b[1] - a[1], b[2] - a[2]]) } }
  }
  const group = display.faces[pick.index]
  if (!group) throw new Error('Die gewählte Fläche gibt es nicht mehr')
  const triangles: Face[] = []
  for (let i = group.start; i < group.start + group.count; i += 3) {
    triangles.push(makePolygon([point(display.triangles[i]!), point(display.triangles[i + 1]!), point(display.triangles[i + 2]!)]))
  }
  const area = triangles.reduce((sum, t) => sum + measureArea(t), 0)
  const shape = triangles.length === 1 ? triangles[0]! : makeCompound(triangles)
  if (triangles.length > 1) for (const t of triangles) t.delete()
  const normal = group.plane ? applyRotation(m, group.plane.normal) : undefined
  return { shape, entity: { kind: 'face', shape: normal ? 'plane' : 'surface', area, direction: normal } }
}

function applyRotation(m: Matrix, [x, y, z]: Vec3): Vec3 {
  return [m[0]! * x + m[4]! * y + m[8]! * z, m[1]! * x + m[5]! * y + m[9]! * z, m[2]! * x + m[6]! * y + m[10]! * z]
}

const vec = (p: { X(): number; Y(): number; Z(): number }): Vec3 => [p.X(), p.Y(), p.Z()]

/** What an exact face or edge is */
function describe(shape: Face | Edge, kind: 'face' | 'edge'): MeasuredEntity {
  const oc = getOC()
  if (kind === 'edge') {
    const edge = shape as Edge
    const adaptor = new oc.BRepAdaptor_Curve(edge.wrapped)
    try {
      const length = edge.length
      const type = adaptor.GetType()
      if (type === oc.GeomAbs_CurveType.GeomAbs_Line) {
        const [start, end] = [edge.startPoint, edge.endPoint]
        const direction = unit([end.x - start.x, end.y - start.y, end.z - start.z])
        start.delete()
        end.delete()
        return { kind, shape: 'line', length, direction }
      }
      if (type === oc.GeomAbs_CurveType.GeomAbs_Circle) {
        const circle = adaptor.Circle()
        const location = circle.Location()
        const axis = circle.Axis()
        const direction = axis.Direction()
        const result: MeasuredEntity = { kind, shape: edge.isClosed ? 'circle' : 'arc', length, radius: circle.Radius(), center: vec(location), direction: vec(direction) }
        for (const object of [direction, axis, location, circle]) object.delete()
        return result
      }
      return { kind, shape: 'curve', length }
    } finally {
      adaptor.delete()
    }
  }
  const face = shape as Face
  const area = measureArea(face)
  const adaptor = new oc.BRepAdaptor_Surface(face.wrapped, true)
  try {
    const type = adaptor.GetType()
    if (type === oc.GeomAbs_SurfaceType.GeomAbs_Plane) {
      const normal = face.normalAt()
      const result: MeasuredEntity = { kind, shape: 'plane', area, direction: [normal.x, normal.y, normal.z] }
      normal.delete()
      return result
    }
    if (type === oc.GeomAbs_SurfaceType.GeomAbs_Cylinder) {
      const cylinder = adaptor.Cylinder()
      const axis = cylinder.Axis()
      const direction = axis.Direction()
      const result: MeasuredEntity = { kind, shape: 'cylinder', area, radius: cylinder.Radius(), direction: vec(direction) }
      for (const object of [direction, axis, cylinder]) object.delete()
      return result
    }
    return { kind, shape: 'surface', area }
  } finally {
    adaptor.delete()
  }
}

/** The shortest distance between two shapes, and the points where it runs */
function shortest(a: AnyShape, b: AnyShape): { distance: number; from: Vec3; to: Vec3 } {
  const oc = getOC()
  const tool = new oc.BRepExtrema_DistShapeShape()
  const progress = new oc.Message_ProgressRange()
  try {
    tool.LoadS1(a.wrapped)
    tool.LoadS2(b.wrapped)
    tool.Perform(progress)
    if (!tool.IsDone() || tool.NbSolution() < 1) throw new Error('Der Abstand ließ sich nicht bestimmen')
    const p = tool.PointOnShape1(1)
    const q = tool.PointOnShape2(1)
    const result = { distance: tool.Value(), from: vec(p), to: vec(q) }
    p.delete()
    q.delete()
    return result
  } finally {
    progress.delete()
    tool.delete()
  }
}

