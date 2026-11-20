/**
 * Reading triangle meshes from STL and 3MF files, in mm.
 */

import { strFromU8, unzipSync } from 'fflate'
import { mergeMeshes, weldMesh, weldTriangles, type TriangleMesh } from 'ribo-geometry'

// --------------------------------------------------------------------- STL

function isBinaryStl(bytes: Uint8Array): boolean {
  if (bytes.length < 84) return false
  const count = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(80, true)
  // Some writers start binary files with "solid" too: the size decides
  return bytes.length === 84 + count * 50
}

/** An STL file, binary or text. STL has no unit: mm is assumed. */
export function readStl(bytes: Uint8Array): TriangleMesh {
  if (isBinaryStl(bytes)) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const count = view.getUint32(80, true)
    const corners = new Float32Array(count * 9)
    for (let t = 0; t < count; t++) {
      // Skip the normal; the corners say which way the triangle faces
      const at = 84 + t * 50 + 12
      for (let k = 0; k < 9; k++) corners[t * 9 + k] = view.getFloat32(at + k * 4, true)
    }
    return weldTriangles(corners)
  }
  const text = strFromU8(bytes)
  if (!/^\s*solid/.test(text)) throw new Error('Keine gültige STL-Datei')
  const corners: number[] = []
  const vertex = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/g
  for (let match = vertex.exec(text); match; match = vertex.exec(text)) corners.push(Number(match[1]), Number(match[2]), Number(match[3]))
  if (corners.some((value) => !Number.isFinite(value))) throw new Error('Die STL-Datei enthält ungültige Zahlen')
  return weldTriangles(corners)
}

// --------------------------------------------------------------------- 3MF

const UNITS: Record<string, number> = { micron: 0.001, millimeter: 1, centimeter: 10, inch: 25.4, foot: 304.8, meter: 1000 }
const MODEL_RELATIONSHIP = 'http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel'

/** A 3MF transform: twelve numbers, a point p goes to p·M (row vectors, translation last) */
type Transform = number[]
const IDENTITY: Transform = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]

function parseTransform(text: string | null): Transform {
  if (!text) return IDENTITY
  const values = text.trim().split(/\s+/).map(Number)
  return values.length === 12 && values.every(Number.isFinite) ? values : IDENTITY
}

/** First a, then b */
function chain(a: Transform, b: Transform): Transform {
  const r: Transform = []
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 3; col++) {
      let value = row === 3 ? b[9 + col]! : 0
      for (let k = 0; k < 3; k++) value += a[row * 3 + k]! * b[k * 3 + col]!
      r.push(value)
    }
  }
  return r
}

function transformed(mesh: TriangleMesh, m: Transform, scale: number): TriangleMesh {
  const vertices = new Float32Array(mesh.vertices.length)
  for (let i = 0; i < vertices.length; i += 3) {
    const [x, y, z] = [mesh.vertices[i]!, mesh.vertices[i + 1]!, mesh.vertices[i + 2]!]
    for (let col = 0; col < 3; col++) vertices[i + col] = (x * m[col]! + y * m[3 + col]! + z * m[6 + col]! + m[9 + col]!) * scale
  }
  return { vertices, triangles: mesh.triangles }
}

/** Child elements by local name, whatever namespace prefix the writer used */
const children = (parent: Element | Document, name: string) => Array.from(parent.getElementsByTagNameNS('*', name))

function readObjectMesh(object: Element): TriangleMesh | undefined {
  const mesh = children(object, 'mesh')[0]
  if (!mesh) return undefined
  const vertexElements = children(mesh, 'vertex')
  const vertices = new Float32Array(vertexElements.length * 3)
  vertexElements.forEach((v, i) => {
    vertices[i * 3] = Number(v.getAttribute('x'))
    vertices[i * 3 + 1] = Number(v.getAttribute('y'))
    vertices[i * 3 + 2] = Number(v.getAttribute('z'))
  })
  const triangleElements = children(mesh, 'triangle')
  const triangles = new Uint32Array(triangleElements.length * 3)
  triangleElements.forEach((t, i) => {
    triangles[i * 3] = Number(t.getAttribute('v1'))
    triangles[i * 3 + 1] = Number(t.getAttribute('v2'))
    triangles[i * 3 + 2] = Number(t.getAttribute('v3'))
  })
  if (triangles.some((index) => index >= vertexElements.length)) throw new Error('Die 3MF-Datei verweist auf Punkte, die es nicht gibt')
  return { vertices, triangles }
}

/**
 * A 3MF file: every build item, with its objects' meshes and components
 * placed by their transforms, in mm. Objects may sit in further model files
 * of the package, as slicers write them.
 */
export function read3mf(bytes: Uint8Array): TriangleMesh {
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(bytes)
  } catch {
    throw new Error('Keine gültige 3MF-Datei')
  }
  const normalize = (path: string) => path.replace(/^\/+/, '')
  const parser = new DOMParser()
  const documents = new Map<string, Document>()
  const documentAt = (path: string): Document => {
    let doc = documents.get(path)
    if (!doc) {
      const file = files[path] ?? files[Object.keys(files).find((name) => name.toLowerCase() === path.toLowerCase()) ?? '']
      if (!file) throw new Error(`In der 3MF-Datei fehlt ${path}`)
      doc = parser.parseFromString(strFromU8(file), 'application/xml')
      if (doc.getElementsByTagName('parsererror').length) throw new Error(`${path} in der 3MF-Datei ist kein gültiges XML`)
      documents.set(path, doc)
    }
    return doc
  }

  // The root model, as the package relationships name it
  let root = '3D/3dmodel.model'
  const relationships = files['_rels/.rels']
  if (relationships) {
    const rels = parser.parseFromString(strFromU8(relationships), 'application/xml')
    const model = children(rels, 'Relationship').find((r) => r.getAttribute('Type') === MODEL_RELATIONSHIP)
    if (model?.getAttribute('Target')) root = normalize(model.getAttribute('Target')!)
  }
  const rootDocument = documentAt(root)
  const unit = rootDocument.documentElement.getAttribute('unit') ?? 'millimeter'
  const scale = UNITS[unit]
  if (scale === undefined) throw new Error(`Unbekannte Einheit „${unit}“ in der 3MF-Datei`)

  const meshes: TriangleMesh[] = []
  const place = (path: string, id: string, transform: Transform, depth: number) => {
    if (depth > 16) throw new Error('Die 3MF-Datei verschachtelt ihre Objekte zu tief')
    const object = children(documentAt(path), 'object').find((o) => o.getAttribute('id') === id)
    if (!object) throw new Error(`Objekt ${id} fehlt in der 3MF-Datei`)
    // Support structures and other helpers are not part of the model
    const type = object.getAttribute('type')
    if (type && type !== 'model' && type !== 'solidsupport') return
    const mesh = readObjectMesh(object)
    if (mesh) meshes.push(transformed(mesh, transform, scale))
    for (const component of children(object, 'component')) {
      const objectId = component.getAttribute('objectid')
      if (!objectId) continue
      // The production extension's path attribute points into another model file
      const target = Array.from(component.attributes).find((a) => a.localName === 'path')?.value
      place(target ? normalize(target) : path, objectId, chain(parseTransform(component.getAttribute('transform')), transform), depth + 1)
    }
  }
  const items = children(rootDocument, 'item')
  if (items.length === 0) throw new Error('Die 3MF-Datei enthält keine Objekte')
  for (const item of items) {
    const id = item.getAttribute('objectid')
    if (id) place(root, id, parseTransform(item.getAttribute('transform')), 0)
  }
  if (meshes.length === 0) throw new Error('Die 3MF-Datei enthält keine Dreiecke')
  return weldMesh(mergeMeshes(meshes))
}

/** The mesh in an STL or 3MF file, by its name */
export function readMeshFile(name: string, bytes: Uint8Array): TriangleMesh {
  const lower = name.toLowerCase()
  if (lower.endsWith('.3mf')) return read3mf(bytes)
  if (lower.endsWith('.stl')) return readStl(bytes)
  throw new Error('Nur STL- und 3MF-Dateien lassen sich importieren')
}
