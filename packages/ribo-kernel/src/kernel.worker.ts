/**
 * Geometry kernel worker: loads OpenCascade once, then answers build and
 * export requests one at a time.
 */

import opencascade from 'replicad-opencascadejs'
import wasmUrl from 'replicad-opencascadejs/wasm?url'
import { setOC, type Shape3D } from 'replicad'
import { IDENTITY, meshDisplayBody, type TriangleMesh } from 'ribo-geometry'
import { buildDesign, exportBodies, meshBody, messageOf, transformed } from './build'
import type { KernelRequest, KernelResponse } from './protocol'

const scope = self as unknown as DedicatedWorkerGlobalScope

const post = (response: KernelResponse, transfer: Transferable[] = []) => scope.postMessage(response, transfer)

const ready = opencascade({ locateFile: () => wasmUrl }).then(
  (oc) => {
    setOC(oc)
    post({ id: 0, type: 'ready' })
  },
  (error: unknown) => {
    post({ id: 0, type: 'failed', message: messageOf(error) })
    throw error
  },
)

function release(bodies: Shape3D[]) {
  for (const body of bodies) body.delete()
}

/** A mesh moved where the assembly puts its component (column-major matrix) */
function placeMesh(mesh: TriangleMesh, m: number[] | undefined): TriangleMesh {
  if (!m) return mesh
  const vertices = new Float32Array(mesh.vertices.length)
  for (let i = 0; i < vertices.length; i += 3) {
    const [x, y, z] = [mesh.vertices[i]!, mesh.vertices[i + 1]!, mesh.vertices[i + 2]!]
    vertices[i] = m[0]! * x + m[4]! * y + m[8]! * z + m[12]!
    vertices[i + 1] = m[1]! * x + m[5]! * y + m[9]! * z + m[13]!
    vertices[i + 2] = m[2]! * x + m[6]! * y + m[10]! * z + m[14]!
  }
  return { vertices, triangles: mesh.triangles }
}

function handle(request: KernelRequest) {
  const started = performance.now()
  const { bodies, components, references, problems } = buildDesign(request.plan)
  try {
    if (request.type === 'export') {
      // Exported where the assembly puts them
      const placed = request.placements ? bodies.map((body, i) => transformed(body, request.placements![components[i]!] ?? IDENTITY)) : bodies
      try {
        const meshes = references.map(({ mesh, component }) => placeMesh(mesh, request.placements?.[component]))
        post({ id: request.id, type: 'exported', blob: exportBodies(placed, request.format, request.title, meshes) })
      } finally {
        if (placed !== bodies) release(placed)
      }
      return
    }
    const meshes = [...bodies.map((body, i) => meshBody(body, components[i])), ...references.map((r) => meshDisplayBody(r.mesh, r.component))]
    const transfer = meshes.flatMap((m) => [m.vertices.buffer, m.normals.buffer, m.triangles.buffer, m.edges.buffer])
    post({ id: request.id, type: 'built', bodies: meshes, problems, duration: performance.now() - started }, transfer)
  } finally {
    release(bodies)
  }
}

scope.onmessage = async (event: MessageEvent<KernelRequest>) => {
  const request = event.data
  try {
    await ready
    handle(request)
  } catch (error) {
    post({ id: request.id, type: 'error', message: messageOf(error) })
  }
}
