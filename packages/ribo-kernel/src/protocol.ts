/** Messages between the kernel service and its worker. */

import type { BodyMesh, BuildPlan, ExportFormat, FeatureProblem, Frame, Matrix, MeasurePick, MeasureResult, ProjectedCurve } from 'ribo-contracts/geometry'

export type KernelRequest =
  | { id: number; type: 'build'; plan: BuildPlan }
  | { id: number; type: 'export'; plan: BuildPlan; format: ExportFormat; title?: string; placements?: Matrix[] }
  | { id: number; type: 'outline'; plan: BuildPlan; body: number; frame: Frame }
  | { id: number; type: 'measure'; plan: BuildPlan; picks: MeasurePick[]; placements: Matrix[] }

export type KernelResponse =
  | { id: 0; type: 'ready' }
  | { id: 0; type: 'failed'; message: string }
  | { id: number; type: 'built'; bodies: BodyMesh[]; problems: FeatureProblem[]; duration: number }
  | { id: number; type: 'exported'; blob: Blob }
  | { id: number; type: 'outlined'; curves: ProjectedCurve[] }
  | { id: number; type: 'measured'; result: MeasureResult }
  | { id: number; type: 'error'; message: string }
