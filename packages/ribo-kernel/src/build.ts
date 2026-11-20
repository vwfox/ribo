/**
 * Replays a build plan with replicad. Runs inside the kernel worker, after
 * OpenCascade has been handed to replicad (setOC).
 */

import {
  Plane,
  cast,
  draw,
  drawCircle,
  drawPolysides,
  genericSweep,
  drawRectangle,
  getOC,
  makeCompound,
  makeCylinder,
  makeVertex,
  measureDistanceBetween,
  measureVolume,
  type AnyShape,
  type Drawing,
  type Edge,
  type Face,
  type Shape3D,
  type Sketch,
  type Wire,
  CompoundSketch,
  Sketches,
} from 'replicad'
import {
  checkMesh,
  decodeMesh,
  flipMesh,
  frameDirection,
  frameToWorld,
  mergeMeshes,
  meshToStl,
  meshVolume,
  scaleMesh,
  splitParts,
  SOLID_TRIANGLE_LIMIT,
  type TriangleMesh,
} from 'ribo-geometry'
import {
  type BodyFace,
  type BodyMesh,
  type BuildPlan,
  type FeatureProblem,
  type HoleFeature,
  type LoopSegment,
  type Matrix,
  type ModifierFeature,
  type PlanFeature,
  type PlanOperation,
  type PlanRegion,
  type PocketFeature,
  type SketchPath,
  type Vec2,
} from 'ribo-contracts/geometry'
import { build3mf } from './threemf'

type SketchFeature = Extract<PlanFeature, { kind: 'sketch' }>
type ProfileFeature = Extract<PlanFeature, { kind: 'extrude' | 'revolve' | 'sweep' }>
type Vec3 = [number, number, number]

/**
 * How far a remembered edge midpoint or face point may lie from the edge or
 * face it stands for. Picks are remembered by position, so a change that
 * moves an edge further than this loses it - the feature then reports it.
 */
const PICK_TOLERANCE = 0.5

const MESH_OPTIONS = { tolerance: 0.02, angularTolerance: 10 }

export interface BuiltDesign {
  bodies: Shape3D[]
  /** Component index of each body */
  components: number[]
  /** Timeline index of the feature that started each body */
  origins: number[]
  /** Imported meshes used as references: shown, but not part of the geometry */
  references: { mesh: TriangleMesh; component: number; origin: number }[]
  problems: FeatureProblem[]
}

type MeshFeature = Extract<PlanFeature, { kind: 'mesh' }>


/**
 * Meshes turned into solids, by mesh data and scale. Sewing thousands of
 * triangles takes seconds, so this is done once and kept as long as the
 * design still uses the mesh; each build gets a copy.
 */
const solidCache = new Map<string, { solid: Shape3D; warning?: string }>()
const decodedCache = new Map<string, TriangleMesh>()

function decoded(feature: MeshFeature): TriangleMesh {
  let mesh = decodedCache.get(feature.mesh)
  if (!mesh) {
    mesh = decodeMesh(feature.mesh)
    decodedCache.set(feature.mesh, mesh)
  }
  return scaleMesh(mesh, feature.scale)
}

/**
 * One closed piece of a mesh as a solid. OpenCascade's STL reader turns the
 * triangles into faces; sewing joins them into a shell, which closes into a
 * solid. Triangles lying in one plane are then merged into one face, so
 * edges and faces can be picked as on any other body.
 */
function partSolid(part: TriangleMesh): { solid: Shape3D; clean: boolean } {
  const oc = getOC()
  // Outward-facing triangles, or the solid would be inside out
  const oriented = meshVolume(part) < 0 ? flipMesh(part) : part
  const file = `/ribo-mesh-${Math.random().toString(36).slice(2)}.stl`
  oc.FS.writeFile(file, meshToStl(oriented))
  const faces = new oc.TopoDS_Shell()
  const reader = new oc.StlAPI_Reader()
  try {
    if (!reader.Read(faces, file)) {
      faces.delete()
      throw new Error('Das Netz ließ sich nicht einlesen')
    }
  } finally {
    reader.delete()
    oc.FS.unlink(file)
  }

  const sewing = new oc.BRepBuilderAPI_Sewing(1e-6, true, true, true, false)
  const explorer = new oc.TopExp_Explorer()
  const maker = new oc.BRepBuilderAPI_MakeSolid()
  const progress = new oc.Message_ProgressRange()
  let plain: Shape3D
  try {
    sewing.Add(faces)
    sewing.Perform(progress)
    explorer.Init(sewing.SewedShape(), oc.TopAbs_ShapeEnum.TopAbs_SHELL, oc.TopAbs_ShapeEnum.TopAbs_SHAPE)
    if (!explorer.More()) throw new Error('Aus dem Netz ließ sich keine geschlossene Hülle bilden')
    maker.Add(oc.TopoDS.Shell(explorer.Current()))
    plain = cast(maker.Solid()) as Shape3D
  } finally {
    progress.delete()
    maker.delete()
    explorer.delete()
    sewing.delete()
    faces.delete()
  }

  const unify = new oc.ShapeUpgrade_UnifySameDomain(plain.wrapped, true, true, false)
  try {
    unify.SetLinearTolerance(1e-4)
    unify.SetAngularTolerance((0.05 * Math.PI) / 180)
    unify.Build()
    const unified = cast(unify.Shape()) as Shape3D
    if (isValidSolid(unified)) {
      plain.delete()
      return { solid: unified, clean: true }
    }
    unified.delete()
  } catch {
    // keep the plain triangles
  } finally {
    unify.delete()
  }
  return { solid: plain, clean: isValidSolid(plain) }
}

/** The mesh as a solid (several closed pieces as one compound), from the cache if it was built before */
function meshSolid(feature: MeshFeature, used: Set<string>): { solid: Shape3D; warning?: string } {
  const key = `${feature.scale}|${feature.mesh}`
  used.add(key)
  let entry = solidCache.get(key)
  if (!entry) {
    const mesh = decoded(feature)
    const count = mesh.triangles.length / 3
    if (count > SOLID_TRIANGLE_LIMIT) {
      throw new Error(`${count.toLocaleString('de-DE')} Dreiecke sind zu viele für einen Körper (höchstens ${SOLID_TRIANGLE_LIMIT.toLocaleString('de-DE')}) – als Referenz verwenden oder das Netz vorher vereinfachen`)
    }
    const check = checkMesh(mesh)
    if (!check.closed) {
      const what = [check.openEdges ? `${check.openEdges} offene Kanten` : '', check.branchingEdges ? `${check.branchingEdges} mehrfach genutzte Kanten` : ''].filter(Boolean).join(', ')
      throw new Error(`Das Netz ist nicht geschlossen (${what}) – als Referenz verwenden oder vorher reparieren`)
    }
    const parts = splitParts(mesh).map(partSolid)
    const solid = parts.length === 1 ? parts[0]!.solid : (makeCompound(parts.map((p) => p.solid)) as unknown as Shape3D)
    if (parts.length > 1) for (const part of parts) part.solid.delete()
    const warning = parts.some((p) => !p.clean) ? 'Der Körper aus dem Netz ist nicht ganz sauber – Schnitte und Abrundungen können fehlschlagen' : undefined
    entry = { solid, warning }
    solidCache.set(key, entry)
  }
  return { solid: entry.solid.clone() as Shape3D, warning: entry.warning }
}

/** Forgets the solids and meshes the last build no longer used */
function pruneCaches(used: Set<string>, meshes: Set<string>) {
  for (const [key, entry] of solidCache) {
    if (used.has(key)) continue
    entry.solid.delete()
    solidCache.delete(key)
  }
  for (const key of decodedCache.keys()) if (!meshes.has(key)) decodedCache.delete(key)
}

/** Point halfway along an arc segment, in its direction of travel */
function arcMidpoint(segment: Extract<LoopSegment, { kind: 'arc' }>): Vec2 {
  const [cx, cy] = segment.center
  const a0 = Math.atan2(segment.from[1] - cy, segment.from[0] - cx)
  const a1 = Math.atan2(segment.to[1] - cy, segment.to[0] - cx)
  let sweep = a1 - a0
  if (segment.ccw) {
    while (sweep <= 0) sweep += 2 * Math.PI
  } else {
    while (sweep >= 0) sweep -= 2 * Math.PI
  }
  const mid = a0 + sweep / 2
  return [cx + segment.radius * Math.cos(mid), cy + segment.radius * Math.sin(mid)]
}

function loopDrawing(loop: LoopSegment[]): Drawing {
  const first = loop[0]!
  if (first.kind === 'circle') return drawCircle(first.radius).translate(first.center[0], first.center[1])

  const pen = draw(first.from)
  loop.forEach((segment, i) => {
    const last = i === loop.length - 1
    if (segment.kind === 'line') {
      // The closing line is added by close()
      if (!last) pen.lineTo(segment.to)
    } else if (segment.kind === 'arc') {
      // End exactly on the start point, so close() finds the loop closed
      pen.threePointsArcTo(last ? first.from : segment.to, arcMidpoint(segment))
    }
  })
  return pen.close()
}

function regionDrawing(region: PlanRegion): Drawing {
  let drawing = loopDrawing(region.outer)
  for (const hole of region.holes) drawing = drawing.cut(loopDrawing(hole))
  return drawing
}

/** The sketch plane, optionally shifted along its normal */
function sketchPlane(sketch: SketchFeature, shift = 0): Plane {
  const { origin, x, normal } = sketch.frame
  return new Plane(
    [origin[0] + normal[0] * shift, origin[1] + normal[1] * shift, origin[2] + normal[2] * shift],
    [...x],
    [...normal],
  )
}

/** Sketch coordinates to world coordinates */
function toWorld(sketch: SketchFeature, point: Vec2): Vec3 {
  return frameToWorld(sketch.frame, point)
}

/** The selected regions as one drawing; adjacent regions merge in 2D */
function profileDrawing(sketch: SketchFeature, feature: ProfileFeature): Drawing {
  if (feature.profiles.length === 0) throw new Error('Kein Profil gewählt')
  const drawings = feature.profiles.map((i) => {
    const region = sketch.regions[i]
    if (!region) throw new Error('Ein gewähltes Profil existiert nicht mehr')
    return regionDrawing(region)
  })
  return drawings.slice(1).reduce((all, next) => all.fuse(next), drawings[0]!)
}

/** The path as a wire in space, drawn on its sketch's plane */
function pathWire(sketch: SketchFeature, path: SketchPath): Wire {
  const first = path.segments[0]
  if (!first) throw new Error('Der Pfad ist leer')
  if (first.kind === 'circle') return (drawCircle(first.radius).translate(first.center[0], first.center[1]).sketchOnPlane(sketchPlane(sketch)) as Sketch).wire
  const pen = draw(first.from)
  for (const segment of path.segments) {
    if (segment.kind === 'line') pen.lineTo(segment.to)
    else if (segment.kind === 'arc') {
      // Through the middle of the arc, which says which way round it goes
      const start = Math.atan2(segment.from[1] - segment.center[1], segment.from[0] - segment.center[0])
      let end = Math.atan2(segment.to[1] - segment.center[1], segment.to[0] - segment.center[0])
      if (segment.clockwise) {
        if (end >= start) end -= 2 * Math.PI
      } else if (end <= start) end += 2 * Math.PI
      const middle = (start + end) / 2
      pen.threePointsArcTo(segment.to, [segment.center[0] + segment.radius * Math.cos(middle), segment.center[1] + segment.radius * Math.sin(middle)])
    }
  }
  const drawing = path.closed ? pen.close() : pen.done()
  return (drawing.sketchOnPlane(sketchPlane(sketch)) as Sketch).wire
}

/** The outer and inner wires of each profile region, as placed on the sketch plane */
function profileWires(placed: Sketch | Sketches | CompoundSketch): { outer: Wire; holes: Wire[] }[] {
  if (placed instanceof Sketches) return placed.sketches.flatMap((s) => profileWires(s))
  if (placed instanceof CompoundSketch) return [{ outer: placed.outerSketch.wire, holes: placed.innerSketches.map((s) => s.wire) }]
  return [{ outer: placed.wire, holes: [] }]
}

/** The profiles drawn along the path; holes in a profile stay holes along the whole way */
function sweepTool(sketch: SketchFeature, path: SketchFeature, feature: Extract<ProfileFeature, { kind: 'sweep' }>, drawing: Drawing): Shape3D {
  const spine = pathWire(path, feature.path)
  const placed = drawing.sketchOnPlane(sketchPlane(sketch)) as Sketch | Sketches | CompoundSketch
  const solids: Shape3D[] = []
  try {
    for (const { outer, holes } of profileWires(placed)) {
      let solid = genericSweep(outer, spine, { transitionMode: feature.corners })
      for (const hole of holes) {
        const core = genericSweep(hole, spine, { transitionMode: feature.corners })
        const cut = solid.cut(core)
        solid.delete()
        core.delete()
        solid = cut
      }
      solids.push(solid)
    }
  } finally {
    spine.delete()
  }
  if (!solids.length) throw new Error('Kein Profil zum Entlangziehen')
  return fuseAll(solids)
}

function toolOf(sketch: SketchFeature, feature: ProfileFeature, sketches: Map<number, SketchFeature>): Shape3D {
  const drawing = profileDrawing(sketch, feature)
  if (feature.kind === 'sweep') {
    const path = sketches.get(feature.pathSketch)
    if (!path) throw new Error('Die Pfadskizze ist nicht verfügbar')
    return sweepTool(sketch, path, feature, drawing)
  }
  if (feature.kind === 'extrude') {
    if (feature.distance <= 0) throw new Error('Abstand muss größer als 0 sein')
    const shift = feature.direction === 'Symmetric' ? -feature.distance / 2 : 0
    const placed = drawing.sketchOnPlane(sketchPlane(sketch, shift)) as Sketch
    return placed.extrude(feature.direction === 'Reversed' ? -feature.distance : feature.distance)
  }
  if (feature.angle <= 0 || feature.angle > 360) throw new Error('Winkel muss zwischen 0 und 360° liegen')
  if (Math.hypot(...feature.axis.direction) < 1e-9) throw new Error('Die Drehachse hat keine Länge')
  const direction = frameDirection(sketch.frame, feature.axis.direction)
  const placed = drawing.sketchOnPlane(sketchPlane(sketch)) as Sketch
  return placed.revolve(direction, { origin: toWorld(sketch, feature.axis.origin), angle: feature.angle })
}

function combine(bodies: Shape3D[], tool: Shape3D, feature: { operation: PlanOperation }): Shape3D[] {
  switch (feature.operation) {
    case 'NewBody':
      return [...bodies, tool]
    case 'Join': {
      if (bodies.length === 0) return [tool]
      const last = bodies[bodies.length - 1]!
      const joined = last.fuse(tool)
      last.delete()
      tool.delete()
      return [...bodies.slice(0, -1), joined]
    }
    case 'Cut':
    case 'Intersect': {
      if (bodies.length === 0) {
        tool.delete()
        throw new Error(feature.operation === 'Cut' ? 'Kein Körper zum Schneiden vorhanden' : 'Kein Körper zum Verschneiden vorhanden')
      }
      const result = bodies.map((body) => {
        const next = feature.operation === 'Cut' ? body.cut(tool) : body.intersect(tool)
        body.delete()
        return next
      })
      tool.delete()
      return result
    }
  }
}

/** For each point, the nearest of the candidates within the pick tolerance */
function nearest<T extends Edge | Face>(points: Vec3[], candidates: { body: number; shape: T }[]): ({ body: number; shape: T } | undefined)[] {
  return points.map((point) => {
    const vertex = makeVertex(point)
    let best: { body: number; shape: T } | undefined
    let bestDistance = PICK_TOLERANCE
    for (const candidate of candidates) {
      const distance = measureDistanceBetween(candidate.shape, vertex)
      if (distance <= bestDistance) {
        best = candidate
        bestDistance = distance
      }
    }
    vertex.delete()
    return best
  })
}

/** Depth of a through hole: far beyond any printable part */
const THROUGH_ALL = 10000
/** Holes start this far in front of the sketch plane, so they cut cleanly through a face lying in it */
const HOLE_LEAD_IN = 0.05

/**
 * All holes of a hole feature as one solid. Each is a half cross-section -
 * radius against depth - revolved around the hole axis.
 */
function holeTool(sketch: SketchFeature, hole: HoleFeature): Shape3D {
  const { x, normal } = sketch.frame
  const drill: Vec3 = hole.reversed ? [normal[0], normal[1], normal[2]] : [-normal[0], -normal[1], -normal[2]]
  const radial: Vec3 = [x[0], x[1], x[2]]
  // Plane containing the axis: x radial, y along the drill direction
  const planeNormal: Vec3 = [
    radial[1] * drill[2] - radial[2] * drill[1],
    radial[2] * drill[0] - radial[0] * drill[2],
    radial[0] * drill[1] - radial[1] * drill[0],
  ]
  const r = hole.diameter / 2
  const R = hole.headDiameter / 2
  const depth = hole.depth ?? THROUGH_ALL
  if (depth <= 0) throw new Error('Tiefe muss größer als 0 sein')
  const lead = -HOLE_LEAD_IN

  // (radius, depth) corners of the cross-section, top to bottom
  let profile: [number, number][]
  if (hole.type === 'Counterbore') {
    if (hole.headDepth <= 0 || hole.headDepth >= depth) throw new Error('Senktiefe muss zwischen 0 und der Bohrungstiefe liegen')
    profile = [[0, lead], [R, lead], [R, hole.headDepth], [r, hole.headDepth], [r, depth], [0, depth]]
  } else if (hole.type === 'Countersink') {
    const half = (hole.countersinkAngle * Math.PI) / 360
    if (half <= 0 || half >= Math.PI / 2) throw new Error('Senkwinkel muss zwischen 0 und 180° liegen')
    const coneDepth = (R - r) / Math.tan(half)
    if (coneDepth >= depth) throw new Error('Die Senkung ist tiefer als die Bohrung')
    profile = [[0, lead], [R + HOLE_LEAD_IN * Math.tan(half), lead], [r, coneDepth], [r, depth], [0, depth]]
  } else {
    profile = [[0, lead], [r, lead], [r, depth], [0, depth]]
  }

  const tools = hole.centers.map((center) => {
    const origin = toWorld(sketch, center)
    const pen = draw(profile[0]!)
    for (const point of profile.slice(1)) pen.lineTo(point)
    const section = pen.close().sketchOnPlane(new Plane(origin, radial, planeNormal)) as Sketch
    return section.revolve(drill, { origin })
  })
  return fuseAll(tools)
}

/** How far the probe for a part's outer face reaches along the hole axis */
const PROBE_LENGTH = 1000

const add3 = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const scale3 = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s]
/** Any unit vector square to the unit vector a */
function across3(a: Vec3): Vec3 {
  const b: Vec3 = Math.abs(a[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]
  const c: Vec3 = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
  return scale3(c, 1 / Math.hypot(...c))
}

/**
 * How far into the body, along the hole axis, the piece of material at the
 * picked hole edge reaches: where its outer face is. The body is cut with a
 * slim cylinder around the axis; of the pieces, the one at the edge counts.
 * Undefined when the body has no material there.
 */
function outerFace(body: Shape3D, pocket: PocketFeature): number | undefined {
  const probe = makeCylinder(pocket.probe, PROBE_LENGTH, pocket.origin, pocket.inward)
  const piece = body.intersect(probe)
  probe.delete()
  const start = makeVertex(pocket.origin)
  const far = add3(pocket.origin, scale3(pocket.inward, PROBE_LENGTH * 2))
  const wall = (drawCircle(pocket.probe * 4).sketchOnPlane(new Plane(far, across3(pocket.inward), pocket.inward)) as Sketch).face()
  try {
    let best: { solid: Shape3D; distance: number } | undefined
    for (const solid of piece.solids) {
      const distance = measureDistanceBetween(start, solid)
      if (!best || distance < best.distance) best = { solid, distance }
    }
    // The piece must touch the edge: around a hole it starts one hole radius off the axis
    if (!best || best.distance > pocket.probe) return undefined
    return PROBE_LENGTH * 2 - measureDistanceBetween(wall, best.solid)
  } finally {
    piece.delete()
    start.delete()
    wall.delete()
  }
}

/**
 * The solid a pocket removes: from the part's outer face back towards the
 * picked edge, or from the picked edge into the part
 */
function pocketTool(pocket: PocketFeature, outer: number): Shape3D {
  const lead = HOLE_LEAD_IN * 4
  // Along the axis, from `near` (towards the touching face) to `far` (outside the part)
  const [near, far] = pocket.from === 'outer' ? [outer - pocket.depth, outer + lead] : [-lead, pocket.depth]
  const start = add3(pocket.origin, scale3(pocket.inward, near))
  const length = far - near
  if (pocket.shape === 'round') return makeCylinder(pocket.radius, length, start, pocket.inward)
  if (pocket.shape === 'hex') {
    // Across flats 2·radius: the corners lie on a circle 2/√3 times as wide
    const plane = new Plane(start, across3(pocket.inward), pocket.inward)
    return (drawPolysides(pocket.radius * (2 / Math.sqrt(3)), 6).sketchOnPlane(plane) as Sketch).extrude(length) as Shape3D
  }
  // A countersink: widest at the outer face, narrowing towards the touching face
  const top = add3(pocket.origin, scale3(pocket.inward, outer + lead))
  const drill = scale3(pocket.inward, -1)
  const radial = across3(pocket.inward)
  const planeNormal: Vec3 = [
    radial[1] * drill[2] - radial[2] * drill[1],
    radial[2] * drill[0] - radial[0] * drill[2],
    radial[0] * drill[1] - radial[1] * drill[0],
  ]
  const bottom = pocket.radiusTo ?? 0
  const widen = (pocket.radius - bottom) / pocket.depth
  const profile: [number, number][] = [
    [0, 0],
    [pocket.radius + lead * widen, 0],
    [bottom, lead + pocket.depth],
    [0, lead + pocket.depth],
  ]
  const pen = draw(profile[0]!)
  for (const point of profile.slice(1)) pen.lineTo(point)
  const section = pen.close().sketchOnPlane(new Plane(top, radial, planeNormal)) as Sketch
  return section.revolve(drill, { origin: top })
}

const POCKET_NAMES = { round: 'Die Senkung', hex: 'Die Mutterfalle', cone: 'Die Kegelsenkung' } as const

/** Cuts a pocket into the bodies of its part that have material at its hole */
function cutPocket(own: Shape3D[], pocket: PocketFeature): { bodies: Shape3D[]; hit: boolean; warning?: string } {
  let hit = false
  let warning: string | undefined
  const bodies = own.map((body) => {
    const outer = outerFace(body, pocket)
    if (outer === undefined) return body
    // Deeper than the part is thick, the pocket leaves nothing to hold on to
    if (pocket.depth >= outer - 0.3) {
      const name = pocket.from === 'contact' ? 'Die Bohrung für die Einschmelzmutter' : POCKET_NAMES[pocket.shape]
      warning = `${name} (${pocket.depth.toFixed(1)} mm) ist so tief wie das Bauteil dick (${outer.toFixed(1)} mm)`
    }
    const tool = pocketTool(pocket, outer)
    const cut = body.cut(tool)
    tool.delete()
    body.delete()
    hit = true
    return cut
  })
  return { bodies, hit, warning }
}

/** Unites several solids into one, deleting the intermediates */
function fuseAll(solids: Shape3D[]): Shape3D {
  let result = solids[0]!
  for (const solid of solids.slice(1)) {
    const fused = result.fuse(solid)
    result.delete()
    solid.delete()
    result = fused
  }
  return result
}

/** True when OpenCascade's checker finds nothing wrong with the shape */
function isValidSolid(shape: Shape3D): boolean {
  const oc = getOC()
  const analyzer = new oc.BRepCheck_Analyzer(shape.wrapped, true, false, false)
  try {
    return analyzer.IsValid(shape.wrapped)
  } finally {
    analyzer.delete()
  }
}

/**
 * Hollows a body, removing the given faces; thickness goes inward.
 *
 * Calls OpenCascade directly rather than through replicad's shell, which
 * hands back whatever the builder produced: on some bodies that is an
 * invalid solid with reversed faces and wrong walls, or the body unchanged.
 * Each result is checked; rounded joins come first, sharp intersections are
 * the fallback that often succeeds where they fail.
 */
function hollow(body: Shape3D, faces: Face[], thickness: number): Shape3D {
  const oc = getOC()
  const volume = measureVolume(body)
  for (const join of [oc.GeomAbs_JoinType.GeomAbs_Arc, oc.GeomAbs_JoinType.GeomAbs_Intersection]) {
    const closing = new oc.NCollection_List_TopoDS_Shape()
    const builder = new oc.BRepOffsetAPI_MakeThickSolid()
    try {
      for (const face of faces) closing.Append(face.wrapped)
      const intersection = join === oc.GeomAbs_JoinType.GeomAbs_Intersection
      builder.MakeThickSolidByJoin(body.wrapped, closing, -thickness, 1e-3, oc.BRepOffset_Mode.BRepOffset_Skin, intersection, false, join, false)
      if (!builder.IsDone()) continue
      const result = cast(builder.Shape()) as Shape3D
      const remaining = measureVolume(result)
      if (remaining > 1e-6 && remaining < volume * (1 - 1e-6) && isValidSolid(result)) return result
      result.delete()
    } catch {
      // try the next join type
    } finally {
      builder.delete()
      closing.delete()
    }
  }
  throw new Error('Schale nicht möglich – Wandstärke zu groß oder die offene Fläche grenzt an eine Rundung. Tipp: Schale vor dem Abrunden anlegen.')
}

/** A unit vector perpendicular to n */
function perpendicular([x, y, z]: Vec3): Vec3 {
  const a: Vec3 = Math.abs(x) < 0.9 ? [1, 0, 0] : [0, 1, 0]
  const c: Vec3 = [y * a[2] - z * a[1], z * a[0] - x * a[2], x * a[1] - y * a[0]]
  const length = Math.hypot(...c)
  return [c[0] / length, c[1] / length, c[2] / length]
}

/**
 * Turns a full shell into a hollow of limited depth: the hollow (body minus
 * shell) is cut down to a slab reaching `depth` in from the open face, and
 * only that is removed from the body. Side walls keep the wall thickness.
 */
function limitDepth(body: Shape3D, shelled: Shape3D, face: Face, at: Vec3, depth: number): Shape3D {
  const n = face.normalAt(at)
  const normal: Vec3 = [n.x, n.y, n.z]
  n.delete()
  const cavity = body.cut(shelled)
  shelled.delete()
  // A slab far wider than the body, from the open face inward
  const size = 1e5
  const plane = new Plane(at, perpendicular(normal), normal)
  const slab = (drawRectangle(size, size).sketchOnPlane(plane) as Sketch).extrude(-depth)
  const limited = cavity.intersect(slab)
  cavity.delete()
  slab.delete()
  const result = body.cut(limited)
  limited.delete()
  return result
}

/** Applies a fillet, chamfer or shell to the bodies its picks lie on */
function modify(bodies: Shape3D[], feature: ModifierFeature): { bodies: Shape3D[]; missing?: string } {
  const points = feature.kind === 'shell' ? feature.faces : feature.edges
  if (points.length === 0) throw new Error(feature.kind === 'shell' ? 'Keine Fläche gewählt' : 'Keine Kante gewählt')
  const size = feature.kind === 'fillet' ? feature.radius : feature.kind === 'chamfer' ? feature.distance : feature.thickness
  if (!(size > 0)) throw new Error('Der Wert muss größer als 0 sein')

  const candidates =
    feature.kind === 'shell'
      ? bodies.flatMap((body, i) => body.faces.map((shape) => ({ body: i, shape: shape as Edge | Face })))
      : bodies.flatMap((body, i) => body.edges.map((shape) => ({ body: i, shape: shape as Edge | Face })))
  try {
    const found = nearest(points, candidates)
    const lost = found.filter((f) => !f).length
    if (lost === points.length) {
      throw new Error(feature.kind === 'shell' ? 'Die gewählten Flächen gibt es nicht mehr' : 'Die gewählten Kanten gibt es nicht mehr')
    }
    const byBody = new Map<number, (Edge | Face)[]>()
    for (const hit of found) {
      if (!hit) continue
      if (!byBody.has(hit.body)) byBody.set(hit.body, [])
      byBody.get(hit.body)!.push(hit.shape)
    }
    const next = bodies.map((body, i) => {
      const picked = byBody.get(i)
      if (!picked) return body
      let result: Shape3D
      if (feature.kind === 'shell') {
        result = hollow(body, picked as Face[], size)
        if (feature.depth !== undefined) result = limitDepth(body, result, picked[0] as Face, feature.faces[0]!, feature.depth)
      } else {
        const edges = picked as Edge[]
        const pick = (edge: Edge) => (edges.some((e) => e.isSame(edge)) ? size : null)
        result = feature.kind === 'fillet' ? body.fillet(pick) : body.chamfer(pick)
      }
      body.delete()
      return result
    })
    const what = feature.kind === 'shell' ? 'Fläche(n)' : 'Kante(n)'
    return { bodies: next, missing: lost ? `${lost} gewählte ${what} nicht mehr gefunden` : undefined }
  } catch (error) {
    const message = messageOf(error)
    if (message === 'Geometrie-Operation fehlgeschlagen') {
      throw new Error(feature.kind === 'shell' ? 'Schale nicht möglich – Wandstärke zu groß?' : 'Nicht möglich – Wert zu groß für die gewählten Kanten?')
    }
    throw error
  } finally {
    for (const candidate of candidates) candidate.shape.delete()
  }
}

/** Replays the plan; a failing feature is reported and skipped. */
export function buildDesign(plan: BuildPlan): BuiltDesign {
  const sketches = new Map<number, SketchFeature>()
  const problems: FeatureProblem[] = []
  let bodies: { shape: Shape3D; component: number; origin: number }[] = []
  const references: BuiltDesign['references'] = []
  const usedSolids = new Set<string>()
  const usedMeshes = new Set<string>()

  /**
   * Runs an operation on the bodies of one component; the others stay as
   * they are. Operations keep the bodies in order and add new ones at the
   * end: those were started by `feature`.
   */
  const within = (component: number, feature: number, operation: (own: Shape3D[]) => Shape3D[]) => {
    const own = bodies.filter((b) => b.component === component)
    const others = bodies.filter((b) => b.component !== component)
    bodies = [...others, ...operation(own.map((b) => b.shape)).map((shape, i) => ({ shape, component, origin: own[i]?.origin ?? feature }))]
  }

  for (const feature of plan.features) {
    try {
      if (feature.kind === 'sketch') {
        sketches.set(feature.index, feature)
        continue
      }
      // Construction planes only place sketches; nothing to build
      if (feature.kind === 'plane') continue
      if (feature.kind === 'mesh') {
        if (!(feature.scale > 0)) throw new Error('Der Maßstab muss größer als 0 sein')
        usedMeshes.add(feature.mesh)
        if (feature.mode === 'reference') {
          references.push({ mesh: decoded(feature), component: feature.component, origin: feature.index })
          continue
        }
        const { solid, warning } = meshSolid(feature, usedSolids)
        if (warning) problems.push({ index: feature.index, message: warning })
        within(feature.component, feature.index, (own) => combine(own, solid, feature))
        continue
      }
      if (feature.kind === 'hole') {
        const sketch = sketches.get(feature.sketch)
        if (!sketch) throw new Error('Die Skizze dieser Bohrung ist nicht verfügbar')
        within(feature.component, feature.index, (own) => {
          if (own.length === 0) throw new Error('Kein Körper zum Bohren vorhanden')
          const tool = holeTool(sketch, feature)
          const next = own.map((body) => {
            const drilled = body.cut(tool)
            body.delete()
            return drilled
          })
          tool.delete()
          return next
        })
        continue
      }
      if (feature.kind === 'pocket') {
        within(feature.component, feature.index, (own) => {
          const { bodies: next, hit, warning } = cutPocket(own, feature)
          if (!hit) problems.push({ index: feature.index, message: 'Senkung oder Mutterfalle: an der Bohrung kein Material gefunden' })
          if (warning) problems.push({ index: feature.index, message: warning })
          return next
        })
        continue
      }
      if (feature.kind === 'fillet' || feature.kind === 'chamfer' || feature.kind === 'shell') {
        within(feature.component, feature.index, (own) => {
          const { bodies: next, missing } = modify(own, feature)
          if (missing) problems.push({ index: feature.index, message: missing })
          return next
        })
        continue
      }
      const sketch = sketches.get(feature.sketch)
      if (!sketch) throw new Error('Die Skizze dieses Features ist nicht verfügbar')
      const tool = toolOf(sketch, feature, sketches)
      within(feature.component, feature.index, (own) => combine(own, tool, feature))
    } catch (error) {
      problems.push({ index: feature.index, message: messageOf(error) })
    }
  }

  pruneCaches(usedSolids, usedMeshes)
  return { bodies: bodies.map((b) => b.shape), components: bodies.map((b) => b.component), origins: bodies.map((b) => b.origin), references, problems }
}

/** Places a shape with a rigid matrix (column-major) */
export function transformed(shape: Shape3D, m: Matrix): Shape3D {
  const oc = getOC()
  const trsf = new oc.gp_Trsf()
  try {
    trsf.SetValues(m[0]!, m[4]!, m[8]!, m[12]!, m[1]!, m[5]!, m[9]!, m[13]!, m[2]!, m[6]!, m[10]!, m[14]!)
    const builder = new oc.BRepBuilderAPI_Transform(shape.wrapped, trsf, true, false)
    try {
      return cast(builder.ModifiedShape(shape.wrapped)) as Shape3D
    } finally {
      builder.delete()
    }
  } finally {
    trsf.delete()
  }
}

/** The plane of a face group when all its normals agree, i.e. the face is flat */
function planeOfGroup(mesh: { vertices: number[]; normals: number[]; triangles: number[] }, start: number, count: number) {
  const first = mesh.triangles[start]!
  const n: Vec3 = [mesh.normals[first * 3]!, mesh.normals[first * 3 + 1]!, mesh.normals[first * 3 + 2]!]
  for (let i = start; i < start + count; i++) {
    const v = mesh.triangles[i]!
    const dot = n[0] * mesh.normals[v * 3]! + n[1] * mesh.normals[v * 3 + 1]! + n[2] * mesh.normals[v * 3 + 2]!
    if (dot < 0.99999) return undefined
  }
  const origin: Vec3 = [mesh.vertices[first * 3]!, mesh.vertices[first * 3 + 1]!, mesh.vertices[first * 3 + 2]!]
  return { origin, normal: n }
}

/**
 * The B-rep face or edge shown as the index-th face group or edge group of
 * meshBody's mesh: the groups carry the shapes' hash codes, which hold within
 * one build only, so the body is meshed the same way again to find them.
 */
export function shownShape(body: Shape3D, kind: 'face' | 'edge', index: number): Face | Edge | undefined {
  const id = kind === 'face' ? body.mesh(MESH_OPTIONS).faceGroups[index]?.faceId : body.meshEdges(MESH_OPTIONS).edgeGroups[index]?.edgeId
  if (id === undefined) return undefined
  const all: (Face | Edge)[] = kind === 'face' ? body.faces : body.edges
  const found = all.find((shape) => shape.hashCode === id)
  for (const shape of all) if (shape !== found) shape.delete()
  return found
}

export function meshBody(body: Shape3D, component = 0): BodyMesh {
  const mesh = body.mesh(MESH_OPTIONS)
  const edges = body.meshEdges(MESH_OPTIONS)
  const [[minX, minY, minZ], [maxX, maxY, maxZ]] = body.boundingBox.bounds
  const edgeGroups = edges.edgeGroups.map((group) => ({ start: group.start * 3, count: group.count * 3 }))
  const faces: BodyFace[] = mesh.faceGroups.map((group) => ({
    start: group.start,
    count: group.count,
    plane: planeOfGroup(mesh, group.start, group.count),
  }))
  return {
    vertices: new Float32Array(mesh.vertices),
    normals: new Float32Array(mesh.normals),
    triangles: new Uint32Array(mesh.triangles),
    edges: new Float32Array(edges.lines),
    edgeGroups,
    bounds: [minX, minY, minZ, maxX, maxY, maxZ],
    volume: measureVolume(body),
    component,
    faces,
  }
}

/** Finer than the display mesh: exports go to the slicer */
const EXPORT_MESH = { tolerance: 0.01, angularTolerance: 5 }

/**
 * The bodies as a file. Reference meshes go into the mesh formats as they
 * are; STEP has no place for them.
 */
export function exportBodies(bodies: Shape3D[], format: 'stl' | 'step' | '3mf', title = 'ribo', references: TriangleMesh[] = []): Blob {
  const meshFormat = format !== 'step'
  if (bodies.length === 0 && (!meshFormat || references.length === 0)) {
    throw new Error(references.length ? 'Referenznetze lassen sich nicht als STEP exportieren – als Körper verwenden oder 3MF/STL wählen' : 'Es gibt keinen Körper zum Exportieren')
  }
  const total = bodies.length + references.length
  if (format === '3mf') {
    const meshes = [
      ...bodies.map((body) => {
        const mesh = body.mesh(EXPORT_MESH)
        return { vertices: mesh.vertices, triangles: mesh.triangles }
      }),
      ...references.map((mesh) => ({ vertices: Array.from(mesh.vertices), triangles: Array.from(mesh.triangles) })),
    ].map((mesh, i) => ({ name: total === 1 ? title : `${title} ${i + 1}`, ...mesh }))
    const bytes = build3mf(title, meshes)
    return new Blob([bytes.buffer as ArrayBuffer], { type: 'model/3mf' })
  }
  if (format === 'stl' && references.length) {
    const meshes = bodies.map((body) => {
      const mesh = body.mesh(EXPORT_MESH)
      return { vertices: new Float32Array(mesh.vertices), triangles: new Uint32Array(mesh.triangles) }
    })
    const bytes = meshToStl(mergeMeshes([...meshes, ...references]))
    return new Blob([bytes.buffer as ArrayBuffer], { type: 'model/stl' })
  }
  const shape: AnyShape = bodies.length === 1 ? bodies[0]! : makeCompound(bodies)
  try {
    return format === 'stl' ? (shape as Shape3D).blobSTL({ ...EXPORT_MESH, binary: true }) : (shape as Shape3D).blobSTEP()
  } finally {
    if (shape !== bodies[0]) shape.delete()
  }
}

export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  // OpenCascade throws plain numbers (pointers to Standard_Failure) or WASM exceptions
  if (typeof error === 'number') return 'Geometrie-Operation fehlgeschlagen'
  if (typeof WebAssembly !== 'undefined' && 'Exception' in WebAssembly && error instanceof (WebAssembly as unknown as { Exception: new () => object }).Exception) {
    return 'Geometrie-Operation fehlgeschlagen'
  }
  return String(error)
}
