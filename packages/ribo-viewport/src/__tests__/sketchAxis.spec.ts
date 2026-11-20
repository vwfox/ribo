import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { sketchXAxis } from '../SceneView'

const v = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z)
const axis = (normal: THREE.Vector3, right: THREE.Vector3) => sketchXAxis(normal, right).toArray().map((c) => Math.round(c * 1e6) / 1e6 + 0)

describe('sketchXAxis', () => {
  it('takes the axis in the face most to the right on screen', () => {
    // The back face, looked at from behind: right on screen is -x
    expect(axis(v(0, 1, 0), v(-1, 0, 0.1))).toEqual([-1, 0, 0])
    // The top face from the usual corner view: x and y are equally right, x wins
    expect(axis(v(0, 0, 1), v(1, 1, 0).normalize())).toEqual([1, 0, 0])
    // The bottom face from below and turned round
    expect(axis(v(0, 0, -1), v(0, -1, 0))).toEqual([0, -1, 0])
  })

  it('makes the normal, x and y a frame looking at the face as it was seen', () => {
    const normal = v(0, 1, 0)
    const x = sketchXAxis(normal, v(-1, 0, 0))
    // y = normal × x points up on screen
    expect(normal.clone().cross(x).toArray().map((c) => c + 0)).toEqual([0, 0, 1])
  })

  it('runs level and to the right on a slanted face', () => {
    const normal = v(0, -1, 1).normalize()
    expect(axis(normal, v(1, 0, 0))).toEqual([1, 0, 0])
    expect(axis(normal, v(-1, 0.2, 0))).toEqual([-1, 0, 0])
    const leaning = v(1, -1, 1).normalize()
    const x = sketchXAxis(leaning, v(1, 1, 0))
    expect(x.z).toBeCloseTo(0, 9)
    expect(x.dot(leaning)).toBeCloseTo(0, 9)
    expect(x.dot(v(1, 1, 0))).toBeGreaterThan(0)
  })
})
