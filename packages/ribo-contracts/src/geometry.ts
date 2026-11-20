/**
 * Geometry data exchanged with the kernel worker.
 *
 * Plain data only and no imports: this file is loaded inside the worker too.
 */

// ---------------------------------------------------------------------------
// Build plan: the design with every expression evaluated, as plain data that
// crosses the worker boundary
// ---------------------------------------------------------------------------

export type PlanPlane = 'XY' | 'XZ' | 'YZ'

type ReadonlyVec3 = readonly [number, number, number]

/**
 * Sketch coordinate systems of the origin planes, right-handed (x × y = normal).
 * A sketch with offset d sits at d · normal. Kernel and viewport both use this,
 * so outlines and solids line up.
 */
export const PLANE_BASIS: Record<PlanPlane, { x: ReadonlyVec3; y: ReadonlyVec3; normal: ReadonlyVec3 }> = {
  XY: { x: [1, 0, 0], y: [0, 1, 0], normal: [0, 0, 1] },
  XZ: { x: [1, 0, 0], y: [0, 0, 1], normal: [0, -1, 0] },
  YZ: { x: [0, 1, 0], y: [0, 0, 1], normal: [1, 0, 0] },
}

export type Vec2 = [number, number]

/**
 * A sketch plane as a right-handed coordinate system: sketch coordinates
 * (u, v) sit at origin + u·x + v·y, and normal = x × y points to the side
 * extrusions grow towards.
 */
export interface Frame {
  origin: [number, number, number]
  x: [number, number, number]
  y: [number, number, number]
  normal: [number, number, number]
}

/** A piece of a profile boundary in sketch coordinates */
export type LoopSegment =
  | { kind: 'line'; from: Vec2; to: Vec2 }
  /** Arc from `from` to `to` around center, counter-clockwise when ccw */
  | { kind: 'arc'; from: Vec2; to: Vec2; center: Vec2; radius: number; ccw: boolean }
  /** A whole circle forming a loop on its own */
  | { kind: 'circle'; center: Vec2; radius: number }

/** A closed area of a sketch: what Fusion calls a profile */
export interface PlanRegion {
  /** Counter-clockwise outer boundary */
  outer: LoopSegment[]
  /** Clockwise inner boundaries */
  holes: LoopSegment[][]
  /** Sampled polygons of outer and holes, for display and picking */
  outline: Vec2[]
  holeOutlines: Vec2[][]
  area: number
  /** A point inside the region */
  inside: Vec2
  /** How many other regions enclose this one; even depths are the default profiles */
  depth: number
}

/** Sketch curves for display */
export type PlanCurve =
  | { kind: 'line'; from: Vec2; to: Vec2; construction: boolean }
  | { kind: 'circle'; center: Vec2; radius: number; construction: boolean }
  /** Counter-clockwise from `from` to `to` */
  | { kind: 'arc'; center: Vec2; radius: number; from: Vec2; to: Vec2; construction: boolean }

export type PlanOperation = 'NewBody' | 'Join' | 'Cut' | 'Intersect'

/** One piece of a sweep path; an arc runs counter-clockwise from `from` to `to` unless `clockwise` */
export type PathSegment =
  | { kind: 'line'; from: Vec2; to: Vec2 }
  | { kind: 'arc'; center: Vec2; radius: number; from: Vec2; to: Vec2; clockwise: boolean }
  | { kind: 'circle'; center: Vec2; radius: number }

/** A chain of sketch curves, each piece starting where the one before ends */
export interface SketchPath {
  segments: PathSegment[]
  closed: boolean
}

export type PlanFeature =
  | { kind: 'sketch'; index: number; frame: Frame; curves: PlanCurve[]; regions: PlanRegion[] }
  /** A construction plane, for display and picking */
  | { kind: 'plane'; index: number; frame: Frame }
  | {
      kind: 'extrude'
      index: number
      /** Timeline index of the sketch */
      sketch: number
      /** Indexes into the sketch's regions */
      profiles: number[]
      operation: PlanOperation
      distance: number
      direction: 'OneSide' | 'Reversed' | 'Symmetric'
    }
  | {
      kind: 'sweep'
      index: number
      /** Timeline index of the profile's sketch */
      sketch: number
      profiles: number[]
      operation: PlanOperation
      /** Timeline index of the path's sketch, and the path in its coordinates */
      pathSketch: number
      path: SketchPath
      corners: 'round' | 'transformed' | 'right'
    }
  | {
      kind: 'mesh'
      index: number
      /** The mesh as stored in the design (see ribo-geometry's encodeMesh), in mm before scaling */
      mesh: string
      scale: number
      /** A solid takes part in booleans; a reference is only shown */
      mode: 'solid' | 'reference'
      operation: PlanOperation
    }
  | {
      kind: 'revolve'
      index: number
      sketch: number
      profiles: number[]
      operation: PlanOperation
      /** Axis in sketch coordinates */
      axis: { origin: Vec2; direction: Vec2 }
      /** Degrees */
      angle: number
    }

export type Vec3 = [number, number, number]

/** Features that modify the bodies built so far */
export type ModifierFeature =
  | { kind: 'fillet'; index: number; edges: Vec3[]; radius: number }
  | { kind: 'chamfer'; index: number; edges: Vec3[]; distance: number }
  /**
   * Hollows the body the faces belong to, removing them; thickness goes
   * inward. With a depth the hollow reaches only that far in from the first face.
   */
  | { kind: 'shell'; index: number; faces: Vec3[]; thickness: number; depth?: number }

/** Holes at points of a sketch, drilled against the sketch normal unless reversed */
export interface HoleFeature {
  kind: 'hole'
  index: number
  /** Timeline index of the sketch */
  sketch: number
  centers: Vec2[]
  type: 'Simple' | 'Counterbore' | 'Countersink'
  diameter: number
  /** Undefined: through all */
  depth?: number
  headDiameter: number
  headDepth: number
  /** Degrees */
  countersinkAngle: number
  reversed: boolean
}

/**
 * A cut a screwed joint makes into one part, in that part's coordinates:
 * a counterbore or countersink for the head, a nut trap, or the hole for a
 * heat-set insert. It reaches `depth` into the part, measured from its outer
 * face along the axis ('outer': the kernel finds that face on the body) or
 * from the face where the hole edge was picked ('contact').
 */
export interface PocketFeature {
  kind: 'pocket'
  index: number
  /** On the hole axis, in the face where the hole edge was picked */
  origin: Vec3
  /** Unit direction into the part's material */
  inward: Vec3
  from: 'outer' | 'contact'
  /** Round, hexagonal (radius across flats / 2) or a cone from `radius` to `radiusTo` */
  shape: 'round' | 'hex' | 'cone'
  radius: number
  radiusTo?: number
  depth: number
  /** Radius around the axis where the part's outer face is looked for */
  probe: number
}

/**
 * A rigid placement as a 4×4 matrix, column-major like three.js: a point p of
 * a component lands at M·p in the assembly.
 */
export type Matrix = number[]

/** Every planned feature knows the component it builds in: 0 is the design itself, i + 1 its i-th component */
export type PlannedFeature = (PlanFeature | ModifierFeature | HoleFeature | PocketFeature) & { component: number }

export interface BuildPlan {
  features: PlannedFeature[]
}

/** A problem with one timeline feature, by its index in Design.features. */
export interface FeatureProblem {
  index: number
  message: string
}

// ---------------------------------------------------------------------------
// Kernel
// ---------------------------------------------------------------------------

export interface BodyMesh {
  /** xyz triples */
  vertices: Float32Array
  normals: Float32Array
  triangles: Uint32Array
  /** Line segment endpoints, xyz pairs */
  edges: Float32Array
  /** Per B-rep edge: first float index into `edges` and number of floats */
  edgeGroups: { start: number; count: number }[]
  /** [minX, minY, minZ, maxX, maxY, maxZ] */
  bounds: [number, number, number, number, number, number]
  /** Volume in mm³ */
  volume: number
  /** Index of the component the body belongs to (0: the design itself) */
  component: number
  /** An imported mesh shown for reference only: no exact geometry behind it */
  reference?: boolean
  /** Timeline index of the feature that started the body; it keeps whether the body is shown */
  origin?: number
  /** Triangle ranges of the B-rep faces, with the plane of the planar ones */
  faces: BodyFace[]
}

export interface BodyFace {
  /** First index into `triangles` and number of indexes */
  start: number
  count: number
  /** Set for planar faces: a point on the face and its outward normal */
  plane?: { origin: Vec3; normal: Vec3 }
}

export interface BuildResult {
  bodies: BodyMesh[]
  problems: FeatureProblem[]
  /** Milliseconds the kernel needed */
  duration: number
}

export type ExportFormat = 'stl' | 'step' | '3mf'

/** A face or edge to measure: its index in a build result body's faces or edge groups */
export interface MeasurePick {
  body: number
  kind: 'face' | 'edge'
  index: number
}

/** What one picked face or edge is, in assembly coordinates */
export interface MeasuredEntity {
  kind: 'face' | 'edge'
  /** line, circle, arc, curve; plane, cylinder, surface */
  shape: 'line' | 'circle' | 'arc' | 'curve' | 'plane' | 'cylinder' | 'surface'
  /** Edges: length, mm */
  length?: number
  /** Faces: area, mm² */
  area?: number
  /** Circles, arcs and cylinders */
  radius?: number
  /** Circles and arcs: centre */
  center?: Vec3
  /** Lines: direction; planes: normal; cylinders: axis */
  direction?: Vec3
}

/** The measure of one or two picks, in assembly coordinates */
export interface MeasureResult {
  entities: MeasuredEntity[]
  /** Two picks: their shortest distance and where it runs */
  distance?: number
  from?: Vec3
  to?: Vec3
  /** Two picks with directions (lines, planes, cylinder axes): the angle between them, degrees 0-90 */
  angle?: number
  /** Two circles or arcs: the distance of their centres */
  centerDistance?: number
}

/** A piece of a body's outline projected onto a sketch plane, in sketch coordinates */
export type ProjectedCurve =
  | { kind: 'line'; from: Vec2; to: Vec2 }
  | { kind: 'circle'; center: Vec2; radius: number }
  /** Counter-clockwise from `from` to `to` */
  | { kind: 'arc'; center: Vec2; from: Vec2; to: Vec2 }
  /** Curves that are neither, e.g. a slanted circle seen as an ellipse, sampled */
  | { kind: 'polyline'; points: Vec2[] }
