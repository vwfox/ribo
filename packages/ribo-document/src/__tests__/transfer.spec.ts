import { describe, expect, it } from 'vitest'
import type { BodyMesh, KernelService } from 'ribo-contracts'
import { DesignDocument } from '../DesignDocument'
import type { SketchSolver } from '../solver'

/** A kernel that builds nothing; these tests look at the model only */
const kernel: KernelService = {
  ready: Promise.resolve(),
  build: async () => ({ bodies: [], problems: [], duration: 0 }),
  export: async () => new Blob(),
  outline: async () => [],
  measure: async () => ({ entities: [] }),
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 0))

async function setup(position: { x?: string; z?: string; rotationZ?: string } = {}) {
  const document = new DesignDocument(kernel, new Promise<SketchSolver>(() => {}))
  const part = document.addComponent()
  part.positionX = position.x ?? '0'
  part.positionZ = position.z ?? '0'
  part.rotationZ = position.rotationZ ?? '0'
  document.activate(undefined)
  const sketch = document.addSketch('XY')
  await settled()
  return { document, part, sketch }
}

describe('transferSketch', () => {
  it('copies a sketch into a part moved sideways onto a plane at the same place in space', async () => {
    const { document, part, sketch } = await setup({ x: '10' })
    const copy = document.transferSketch(sketch, part, 'copy')
    await settled()
    expect(copy).not.toBe(sketch)
    expect(copy.component).toBe(part)
    expect(sketch.component).toBeFalsy()
    expect(copy.reference?.base).toBe('Face')
    expect(copy.reference?.component).toBe(part)
    // The part sits 10 mm along x: in its coordinates the plane starts 10 mm before its origin
    expect(document.sketchPlan(copy)!.frame.origin).toEqual([-10, 0, 0])
    expect(document.sketchPlan(copy)!.frame.x).toEqual([1, 0, 0])
  })

  it('keeps the in-plane orientation of a turned part', async () => {
    const { document, part, sketch } = await setup({ rotationZ: '90' })
    const copy = document.transferSketch(sketch, part, 'copy')
    await settled()
    const frame = document.sketchPlan(copy)!.frame
    // Turned by 90° about z, world x is the part's -y
    expect(frame.x[0]).toBeCloseTo(0)
    expect(frame.x[1]).toBeCloseTo(-1)
  })

  it('uses an origin plane with an offset where the plane only moves along its normal', async () => {
    const { document, part, sketch } = await setup({ z: '5' })
    const copy = document.transferSketch(sketch, part, 'copy')
    expect(copy.reference).toBeFalsy()
    expect(copy.plane).toBe('XY')
    expect(copy.offset).toBe('-5')
  })

  it('takes the features built on a moved sketch along', async () => {
    const { document, part, sketch } = await setup()
    const extrude = document.addExtrude(sketch)
    document.transferSketch(sketch, part, 'move')
    expect(sketch.component).toBe(part)
    expect(extrude.component).toBe(part)
    expect(document.componentIndexOf(extrude)).toBe(1)
  })
})

describe('visibility', () => {
  it('shows a sketch until a feature uses it, unless set otherwise', async () => {
    const { document, sketch } = await setup()
    expect(document.isSketchShown(sketch)).toBe(true)
    document.addExtrude(sketch)
    expect(document.isSketchShown(sketch)).toBe(false)
    document.setSketchShown(sketch, true)
    expect(document.isSketchShown(sketch)).toBe(true)
  })

  it('hides a body by the feature that started it, and with its component', async () => {
    const { document, part, sketch } = await setup()
    const extrude = document.addExtrude(sketch)
    const index = document.design.value.features.indexOf(extrude)
    const body = { component: 0, origin: index } as BodyMesh
    expect(document.isBodyShown(body)).toBe(true)
    document.setBodyShown(body, false)
    expect(extrude.bodyHidden).toBe(true)
    expect(document.isBodyShown(body)).toBe(false)
    document.setBodyShown(body, true)
    expect(document.isBodyShown(body)).toBe(true)
    expect(document.isBodyShown({ component: 1 } as BodyMesh)).toBe(true)
    part.visible = false
    expect(document.isBodyShown({ component: 1 } as BodyMesh)).toBe(false)
  })
})
