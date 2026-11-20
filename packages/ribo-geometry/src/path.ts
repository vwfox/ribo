/**
 * Paths for sweeps: the lines, arcs and circles of a sketch joined end to
 * end into one chain, ordered and turned so each piece starts where the one
 * before it ends.
 */

import type { PathSegment, PlanCurve, SketchPath, Vec2 } from 'ribo-contracts/geometry'

/** Ends closer than this meet */
const JOIN_MM = 1e-4

const same = (a: Vec2, b: Vec2) => Math.hypot(a[0] - b[0], a[1] - b[1]) < JOIN_MM

const ends = (s: PathSegment): [Vec2, Vec2] | undefined => (s.kind === 'circle' ? undefined : [s.from, s.to])

/** The same piece run the other way */
function reversed(s: PathSegment): PathSegment {
  if (s.kind === 'line') return { kind: 'line', from: s.to, to: s.from }
  if (s.kind === 'arc') return { ...s, from: s.to, to: s.from, clockwise: !s.clockwise }
  return s
}

/**
 * The one chain the sketch's curves form, construction curves left out.
 * Throws when there is none, or more than one, or it branches.
 */
export function sketchPath(curves: PlanCurve[]): SketchPath {
  const pieces: PathSegment[] = curves
    .filter((c) => !c.construction)
    .map((c) => (c.kind === 'line' ? { kind: 'line', from: c.from, to: c.to } : c.kind === 'arc' ? { kind: 'arc', center: c.center, radius: c.radius, from: c.from, to: c.to, clockwise: false } : { kind: 'circle', center: c.center, radius: c.radius }))
  if (pieces.length === 0) throw new Error('Die Pfadskizze enthält keine Linien oder Bögen')
  const circles = pieces.filter((p) => p.kind === 'circle')
  if (circles.length) {
    if (pieces.length > 1) throw new Error('Ein Kreis ist schon ein geschlossener Pfad – die Pfadskizze darf sonst nichts enthalten')
    return { segments: circles, closed: true }
  }

  // Start at a loose end if there is one; a closed loop starts anywhere
  const count = (point: Vec2) => pieces.reduce((n, p) => n + (ends(p)!.filter((e) => same(e, point)).length), 0)
  for (const p of pieces) for (const e of ends(p)!) if (count(e) > 2) throw new Error('Der Pfad verzweigt sich – nur ein Linienzug ohne Abzweige geht')
  const loose = pieces.flatMap((p) => ends(p)!.filter((e) => count(e) === 1))
  const rest = [...pieces]
  const start = loose.length ? rest.findIndex((p) => ends(p)!.some((e) => same(e, loose[0]!))) : 0
  let first = rest.splice(start, 1)[0]!
  if (loose.length && !same(ends(first)![0], loose[0]!)) first = reversed(first)

  const chain = [first]
  while (rest.length) {
    const tail = ends(chain[chain.length - 1]!)![1]
    const index = rest.findIndex((p) => ends(p)!.some((e) => same(e, tail)))
    if (index < 0) break
    let next = rest[index]!
    if (!same(ends(next)![0], tail)) next = reversed(next)
    chain.push(next)
    rest.splice(index, 1)
  }
  if (rest.length) throw new Error('Die Pfadskizze enthält mehrere getrennte Linienzüge – nur einen zeichnen oder die übrigen zu Hilfslinien machen')
  const closed = chain.length > 1 && same(ends(chain[0]!)![0], ends(chain[chain.length - 1]!)![1])
  return { segments: chain, closed }
}
