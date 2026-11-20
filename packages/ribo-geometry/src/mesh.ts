/**
 * Triangle meshes from STL and 3MF files: storing them in the design,
 * welding loose triangles into a connected mesh, checking it is closed, and
 * turning it into a body for display when it is used as a reference only.
 */

import { deflateSync, inflateSync } from 'fflate'
import type { BodyFace, BodyMesh, Vec3 } from 'ribo-contracts/geometry'

/** Indexed triangles: xyz triples and three vertex indexes per triangle */
export interface TriangleMesh {
  vertices: Float32Array
  triangles: Uint32Array
}

/** Beyond this many triangles a mesh is too slow to turn into a solid */
export const SOLID_TRIANGLE_LIMIT = 100_000

// ------------------------------------------------------------------ storage

function toBase64(bytes: Uint8Array): string {
  let text = ''
  // String.fromCharCode takes its arguments on the stack: go in slices
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(text)
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** The mesh as text for the design file: deflated binary in base64 */
export function encodeMesh(mesh: TriangleMesh): string {
  const vertexCount = mesh.vertices.length / 3
  const triangleCount = mesh.triangles.length / 3
  const bytes = new Uint8Array(8 + mesh.vertices.byteLength + mesh.triangles.byteLength)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, vertexCount, true)
  view.setUint32(4, triangleCount, true)
  let at = 8
  for (const value of mesh.vertices) {
    view.setFloat32(at, value, true)
    at += 4
  }
  for (const value of mesh.triangles) {
    view.setUint32(at, value, true)
    at += 4
  }
  return toBase64(deflateSync(bytes, { level: 6 }))
}

export function decodeMesh(text: string): TriangleMesh {
  if (!text) throw new Error('Das Netz ist leer')
  let bytes: Uint8Array
  try {
    bytes = inflateSync(fromBase64(text))
  } catch {
    throw new Error('Die Netzdaten sind beschädigt')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const vertexCount = view.getUint32(0, true)
  const triangleCount = view.getUint32(4, true)
  if (bytes.length !== 8 + vertexCount * 12 + triangleCount * 12) throw new Error('Die Netzdaten sind beschädigt')
  const vertices = new Float32Array(vertexCount * 3)
  const triangles = new Uint32Array(triangleCount * 3)
  let at = 8
  for (let i = 0; i < vertices.length; i++, at += 4) vertices[i] = view.getFloat32(at, true)
  for (let i = 0; i < triangles.length; i++, at += 4) {
    const index = view.getUint32(at, true)
    if (index >= vertexCount) throw new Error('Die Netzdaten sind beschädigt')
    triangles[i] = index
  }
  return { vertices, triangles }
}

// ------------------------------------------------------------------ welding

/** Corners closer than this are one vertex */
const WELD_MM = 1e-4

/**
 * Joins triangles given corner by corner (nine floats each, as in STL) into
 * an indexed mesh: corners at the same place become one vertex. Triangles
 * that collapse to a line or point are dropped.
 */
export function weldTriangles(corners: ArrayLike<number>, tolerance = WELD_MM): TriangleMesh {
  const index = new Map<string, number>()
  const vertices: number[] = []
  const triangles: number[] = []
  const vertexAt = (x: number, y: number, z: number) => {
    const key = `${Math.round(x / tolerance)},${Math.round(y / tolerance)},${Math.round(z / tolerance)}`
    let i = index.get(key)
    if (i === undefined) {
      i = vertices.length / 3
      index.set(key, i)
      vertices.push(x, y, z)
    }
    return i
  }
  for (let t = 0; t + 8 < corners.length; t += 9) {
    const a = vertexAt(corners[t]!, corners[t + 1]!, corners[t + 2]!)
    const b = vertexAt(corners[t + 3]!, corners[t + 4]!, corners[t + 5]!)
    const c = vertexAt(corners[t + 6]!, corners[t + 7]!, corners[t + 8]!)
    if (a !== b && b !== c && a !== c) triangles.push(a, b, c)
  }
  return { vertices: new Float32Array(vertices), triangles: new Uint32Array(triangles) }
}

/** Welds an indexed mesh whose vertices may repeat, as 3MF files sometimes do */
export function weldMesh(mesh: TriangleMesh, tolerance = WELD_MM): TriangleMesh {
  const corners = new Float32Array(mesh.triangles.length * 3)
  mesh.triangles.forEach((v, i) => corners.set(mesh.vertices.subarray(v * 3, v * 3 + 3), i * 3))
  return weldTriangles(corners, tolerance)
}

/** Several meshes as one */
export function mergeMeshes(meshes: TriangleMesh[]): TriangleMesh {
  const vertexCount = meshes.reduce((n, m) => n + m.vertices.length, 0)
  const triangleCount = meshes.reduce((n, m) => n + m.triangles.length, 0)
  const vertices = new Float32Array(vertexCount)
  const triangles = new Uint32Array(triangleCount)
  let v = 0
  let t = 0
  for (const mesh of meshes) {
    vertices.set(mesh.vertices, v)
    for (let i = 0; i < mesh.triangles.length; i++) triangles[t + i] = mesh.triangles[i]! + v / 3
    v += mesh.vertices.length
    t += mesh.triangles.length
  }
  return { vertices, triangles }
}

export function scaleMesh(mesh: TriangleMesh, factor: number): TriangleMesh {
  if (factor === 1) return mesh
  return { vertices: mesh.vertices.map((x) => x * factor), triangles: mesh.triangles }
}

// --------------------------------------------------------------- inspection

/** One number per edge, the same either way round; n is the vertex count */
const edgeKey = (a: number, b: number, n: number) => (a < b ? a * n + b : b * n + a)

/** For each edge (by its two vertices), the triangles that use it */
function edgeUses(mesh: TriangleMesh): Map<number, number[]> {
  const uses = new Map<number, number[]>()
  const n = mesh.vertices.length / 3
  const count = mesh.triangles.length / 3
  for (let t = 0; t < count; t++) {
    for (let k = 0; k < 3; k++) {
      const key = edgeKey(mesh.triangles[t * 3 + k]!, mesh.triangles[t * 3 + ((k + 1) % 3)]!, n)
      const list = uses.get(key)
      if (list) list.push(t)
      else uses.set(key, [t])
    }
  }
  return uses
}

export interface MeshCheck {
  /** Every edge is shared by exactly two triangles: the mesh encloses a volume */
  closed: boolean
  /** Edges used by one triangle only: holes in the surface */
  openEdges: number
  /** Edges used by more than two triangles */
  branchingEdges: number
  /** Pieces not connected to each other */
  parts: number
}

export function checkMesh(mesh: TriangleMesh): MeshCheck {
  let openEdges = 0
  let branchingEdges = 0
  for (const list of edgeUses(mesh).values()) {
    if (list.length === 1) openEdges++
    else if (list.length > 2) branchingEdges++
  }
  return { closed: openEdges === 0 && branchingEdges === 0, openEdges, branchingEdges, parts: splitParts(mesh).length }
}

/** The pieces of a mesh that share no vertex with each other, each with its own vertices */
export function splitParts(mesh: TriangleMesh): TriangleMesh[] {
  const vertexCount = mesh.vertices.length / 3
  const parent = new Int32Array(vertexCount).map((_, i) => i)
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!
      i = parent[i]!
    }
    return i
  }
  const union = (a: number, b: number) => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent[ra] = rb
  }
  const count = mesh.triangles.length / 3
  for (let t = 0; t < count; t++) {
    union(mesh.triangles[t * 3]!, mesh.triangles[t * 3 + 1]!)
    union(mesh.triangles[t * 3]!, mesh.triangles[t * 3 + 2]!)
  }
  const byRoot = new Map<number, number[]>()
  for (let t = 0; t < count; t++) {
    const root = find(mesh.triangles[t * 3]!)
    const list = byRoot.get(root)
    if (list) list.push(t)
    else byRoot.set(root, [t])
  }
  if (byRoot.size <= 1) return count ? [mesh] : []
  return [...byRoot.values()].map((list) => {
    const renumber = new Map<number, number>()
    const vertices: number[] = []
    const triangles = new Uint32Array(list.length * 3)
    list.forEach((t, i) => {
      for (let k = 0; k < 3; k++) {
        const v = mesh.triangles[t * 3 + k]!
        let n = renumber.get(v)
        if (n === undefined) {
          n = vertices.length / 3
          renumber.set(v, n)
          vertices.push(mesh.vertices[v * 3]!, mesh.vertices[v * 3 + 1]!, mesh.vertices[v * 3 + 2]!)
        }
        triangles[i * 3 + k] = n
      }
    })
    return { vertices: new Float32Array(vertices), triangles }
  })
}

/** Enclosed volume in mm³; negative when the triangles face inward */
export function meshVolume(mesh: TriangleMesh): number {
  const v = mesh.vertices
  let sum = 0
  for (let t = 0; t < mesh.triangles.length; t += 3) {
    const a = mesh.triangles[t]! * 3
    const b = mesh.triangles[t + 1]! * 3
    const c = mesh.triangles[t + 2]! * 3
    // Signed volume of the tetrahedron from the origin
    sum +=
      v[a]! * (v[b + 1]! * v[c + 2]! - v[b + 2]! * v[c + 1]!) -
      v[a + 1]! * (v[b]! * v[c + 2]! - v[b + 2]! * v[c]!) +
      v[a + 2]! * (v[b]! * v[c + 1]! - v[b + 1]! * v[c]!)
  }
  return sum / 6
}

/** The same mesh with every triangle turned the other way round */
export function flipMesh(mesh: TriangleMesh): TriangleMesh {
  const triangles = mesh.triangles.slice()
  for (let t = 0; t < triangles.length; t += 3) [triangles[t + 1], triangles[t + 2]] = [triangles[t + 2]!, triangles[t + 1]!]
  return { vertices: mesh.vertices, triangles }
}

/** Binary STL of the mesh, as OpenCascade's STL reader takes it */
export function meshToStl(mesh: TriangleMesh): Uint8Array {
  const count = mesh.triangles.length / 3
  const bytes = new Uint8Array(84 + count * 50)
  const view = new DataView(bytes.buffer)
  // OpenCascade takes a file whose first bytes are all below 128 for text STL: a header that is not
  bytes.fill(0xff, 0, 80)
  view.setUint32(80, count, true)
  let at = 84
  for (let t = 0; t < count; t++) {
    at += 12 // the normal: readers work it out from the corners
    for (let k = 0; k < 3; k++) {
      const v = mesh.triangles[t * 3 + k]! * 3
      view.setFloat32(at, mesh.vertices[v]!, true)
      view.setFloat32(at + 4, mesh.vertices[v + 1]!, true)
      view.setFloat32(at + 8, mesh.vertices[v + 2]!, true)
      at += 12
    }
    at += 2
  }
  return bytes
}

// ------------------------------------------------------------ display body

/** Neighbouring triangles whose normals differ less than this lie in one flat face */
const FLAT_COS = Math.cos((0.5 * Math.PI) / 180)
/** Neighbouring triangles whose normals differ less than this lie on one smooth face */
const SMOOTH_COS = Math.cos((25 * Math.PI) / 180)

function triangleNormals(mesh: TriangleMesh): Float32Array {
  const v = mesh.vertices
  const count = mesh.triangles.length / 3
  const normals = new Float32Array(count * 3)
  for (let t = 0; t < count; t++) {
    const a = mesh.triangles[t * 3]! * 3
    const b = mesh.triangles[t * 3 + 1]! * 3
    const c = mesh.triangles[t * 3 + 2]! * 3
    const ux = v[b]! - v[a]!, uy = v[b + 1]! - v[a + 1]!, uz = v[b + 2]! - v[a + 2]!
    const wx = v[c]! - v[a]!, wy = v[c + 1]! - v[a + 1]!, wz = v[c + 2]! - v[a + 2]!
    const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx
    const length = Math.hypot(nx, ny, nz) || 1
    normals[t * 3] = nx / length
    normals[t * 3 + 1] = ny / length
    normals[t * 3 + 2] = nz / length
  }
  return normals
}

/**
 * Groups the triangles into faces as a CAD body has them: flat faces first,
 * where neighbouring triangles lie in one plane, then the leftover single
 * triangles into smooth faces across gentle bends.
 */
function groupFaces(mesh: TriangleMesh, normals: Float32Array, uses: Map<number, number[]>): { face: Int32Array; flat: boolean[] } {
  const count = mesh.triangles.length / 3
  const face = new Int32Array(count).fill(-1)
  const flat: boolean[] = []
  const dot = (a: number, b: number) => normals[a * 3]! * normals[b * 3]! + normals[a * 3 + 1]! * normals[b * 3 + 1]! + normals[a * 3 + 2]! * normals[b * 3 + 2]!
  const neighbours = (t: number) => {
    const result: number[] = []
    for (let k = 0; k < 3; k++) {
      const list = uses.get(edgeKey(mesh.triangles[t * 3 + k]!, mesh.triangles[t * 3 + ((k + 1) % 3)]!, mesh.vertices.length / 3))!
      // Only across edges two triangles share: a branching edge separates faces
      if (list.length === 2) result.push(list[0] === t ? list[1]! : list[0]!)
    }
    return result
  }
  const grow = (seed: number, id: number, joins: (from: number, to: number) => boolean, free: (t: number) => boolean) => {
    const members = [seed]
    face[seed] = id
    for (let i = 0; i < members.length; i++) {
      for (const next of neighbours(members[i]!)) {
        if (face[next] === -1 && free(next) && joins(members[i]!, next)) {
          face[next] = id
          members.push(next)
        }
      }
    }
    return members
  }

  // Flat faces: every triangle within the tolerance of the seed's normal; single triangles wait for pass two
  const single = new Uint8Array(count)
  for (let t = 0; t < count; t++) {
    if (face[t] !== -1) continue
    const members = grow(t, flat.length, (_, next) => dot(t, next) > FLAT_COS, () => true)
    if (members.length > 1) {
      flat.push(true)
    } else {
      face[t] = -1
      single[t] = 1
    }
  }
  // Smooth faces from the single triangles left over
  for (let t = 0; t < count; t++) {
    if (face[t] !== -1) continue
    grow(t, flat.length, (from, next) => dot(from, next) > SMOOTH_COS, (next) => single[next] === 1)
    flat.push(false)
  }
  return { face, flat }
}

/**
 * The mesh as a body for the viewport, without OpenCascade: triangles grouped
 * into faces (flat ones know their plane, for joints and measuring), and the
 * sharp creases and open borders drawn as edges.
 */
export function meshDisplayBody(mesh: TriangleMesh, component: number): BodyMesh {
  const count = mesh.triangles.length / 3
  const normals = triangleNormals(mesh)
  const uses = edgeUses(mesh)
  const { face, flat } = groupFaces(mesh, normals, uses)

  // Triangles in face order, each face with its own copies of its vertices
  const order = Array.from({ length: count }, (_, t) => t).sort((a, b) => face[a]! - face[b]!)
  const vertices: number[] = []
  // At most three copies per triangle
  const vertexNormals = new Float32Array(count * 9)
  const triangles = new Uint32Array(count * 3)
  const faces: BodyFace[] = []
  let current = -1
  let copies = new Map<number, number>()
  order.forEach((t, i) => {
    const f = face[t]!
    if (f !== current) {
      current = f
      copies = new Map()
      faces.push({ start: i * 3, count: 0 })
    }
    const entry = faces[faces.length - 1]!
    entry.count += 3
    for (let k = 0; k < 3; k++) {
      const v = mesh.triangles[t * 3 + k]!
      let copy = copies.get(v)
      if (copy === undefined) {
        copy = vertices.length / 3
        copies.set(v, copy)
        vertices.push(mesh.vertices[v * 3]!, mesh.vertices[v * 3 + 1]!, mesh.vertices[v * 3 + 2]!)
      }
      // Flat faces take the triangle's normal; on smooth ones the normals add up to an average
      vertexNormals[copy * 3] = vertexNormals[copy * 3]! + normals[t * 3]!
      vertexNormals[copy * 3 + 1] = vertexNormals[copy * 3 + 1]! + normals[t * 3 + 1]!
      vertexNormals[copy * 3 + 2] = vertexNormals[copy * 3 + 2]! + normals[t * 3 + 2]!
      triangles[i * 3 + k] = copy
    }
  })
  for (let i = 0; i < vertices.length; i += 3) {
    const length = Math.hypot(vertexNormals[i]!, vertexNormals[i + 1]!, vertexNormals[i + 2]!) || 1
    vertexNormals[i] = vertexNormals[i]! / length
    vertexNormals[i + 1] = vertexNormals[i + 1]! / length
    vertexNormals[i + 2] = vertexNormals[i + 2]! / length
  }
  for (const entry of faces) {
    const first = order[entry.start / 3]!
    if (!flat[face[first]!]) continue
    const v = mesh.triangles[first * 3]! * 3
    const origin: Vec3 = [mesh.vertices[v]!, mesh.vertices[v + 1]!, mesh.vertices[v + 2]!]
    const normal: Vec3 = [normals[first * 3]!, normals[first * 3 + 1]!, normals[first * 3 + 2]!]
    entry.plane = { origin, normal }
  }

  // Edges where two faces meet at a crease, and open borders
  const edges: number[] = []
  const edgeGroups: { start: number; count: number }[] = []
  for (const [key, list] of uses) {
    const crease =
      list.length !== 2 ||
      (face[list[0]!] !== face[list[1]!] &&
        normals[list[0]! * 3]! * normals[list[1]! * 3]! + normals[list[0]! * 3 + 1]! * normals[list[1]! * 3 + 1]! + normals[list[0]! * 3 + 2]! * normals[list[1]! * 3 + 2]! < SMOOTH_COS)
    if (!crease) continue
    const n = mesh.vertices.length / 3
    const a = Math.floor(key / n) * 3
    const b = (key % n) * 3
    edgeGroups.push({ start: edges.length, count: 6 })
    edges.push(mesh.vertices[a]!, mesh.vertices[a + 1]!, mesh.vertices[a + 2]!, mesh.vertices[b]!, mesh.vertices[b + 1]!, mesh.vertices[b + 2]!)
  }

  const bounds: BodyMesh['bounds'] = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
  for (let i = 0; i < mesh.vertices.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      bounds[k] = Math.min(bounds[k]!, mesh.vertices[i + k]!)
      bounds[k + 3] = Math.max(bounds[k + 3]!, mesh.vertices[i + k]!)
    }
  }
  return {
    vertices: new Float32Array(vertices),
    normals: vertexNormals.slice(0, vertices.length),
    triangles,
    edges: new Float32Array(edges),
    edgeGroups,
    bounds,
    volume: Math.abs(meshVolume(mesh)),
    component,
    faces,
  }
}
