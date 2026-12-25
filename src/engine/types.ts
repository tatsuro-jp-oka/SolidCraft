/**
 * SolidCraft Web — shared document model.
 * A design is a parametric feature timeline: parameters (expressions) + features (shape operations).
 * Units are millimetres; +Z is up.
 */

export type NumExpr = number | string
export type Vec3 = [NumExpr, NumExpr, NumExpr]
export type Vec2 = [NumExpr, NumExpr]

export interface Parameter {
  name: string
  value: NumExpr
  comment?: string
}

export type Operation = 'new' | 'add' | 'subtract' | 'intersect'
export type Axis = 'x' | 'y' | 'z'

export type FeatureType = 'box' | 'cylinder' | 'cone' | 'sphere' | 'torus' | 'prism' | 'polygon'

export interface FeatureBase {
  id: string
  /** Feature label shown in the timeline. */
  name: string
  /**
   * 'new' (default) creates a body; 'add' / 'subtract' / 'intersect' combines the
   * tool geometry with the bodies named in `targets`.
   */
  operation?: Operation
  /** Name of the body the feature creates (operation 'new' only). */
  body_name?: string
  /** Names of the body (or bodies) a combine operation applies to. */
  targets?: string[]
  suppressed?: boolean
  /** CSS hex colour of the body (used when the feature creates a body). */
  color?: string
}

export interface BoxFeature extends FeatureBase {
  type: 'box'
  length: NumExpr
  width: NumExpr
  height: NumExpr
  /** Minimum corner of the box (min X, min Y, min Z). Default [0, 0, 0]. */
  corner?: Vec3
}

export interface CylinderFeature extends FeatureBase {
  type: 'cylinder'
  radius: NumExpr
  height: NumExpr
  /** Centre of the base circle. Default [0, 0, 0]. */
  center?: Vec3
  /** Extrusion axis, the solid extends from center along +axis. Default 'z'. */
  axis?: Axis
}

export interface ConeFeature extends FeatureBase {
  type: 'cone'
  radius: NumExpr
  radius_top?: NumExpr
  height: NumExpr
  center?: Vec3
  axis?: Axis
}

export interface SphereFeature extends FeatureBase {
  type: 'sphere'
  radius: NumExpr
  center?: Vec3
}

export interface TorusFeature extends FeatureBase {
  type: 'torus'
  radius: NumExpr
  tube: NumExpr
  center?: Vec3
  axis?: Axis
}

export interface PrismFeature extends FeatureBase {
  type: 'prism'
  sides: NumExpr
  radius: NumExpr
  height: NumExpr
  center?: Vec3
  axis?: Axis
}

export type PolygonHole =
  | { type: 'circle'; center: Vec2; radius: NumExpr }
  | { type: 'polygon'; points: Vec2[] }

export interface PolygonFeature extends FeatureBase {
  type: 'polygon'
  /** Closed outline in the XY plane. */
  points: Vec2[]
  /** Extrusion depth along +Z. */
  depth: NumExpr
  /** Z of the base of the extrusion. Default 0. */
  z?: NumExpr
  holes?: PolygonHole[]
}

/** Boolean combine of an existing body (`tool`) into the bodies named in `targets`. */
export interface CombineFeature extends FeatureBase {
  type: 'combine'
  /** Name of the body used as the cutting/adding tool. */
  tool: string
  operation?: Operation
  /** Remove the tool body after the combine (default true). */
  consume_tool?: boolean
}

export type Feature = BoxFeature | CylinderFeature | ConeFeature | SphereFeature | TorusFeature | PrismFeature | PolygonFeature | CombineFeature

export interface DesignDoc {
  version: 1
  name: string
  parameters: Parameter[]
  features: Feature[]
}

export function emptyDoc(name: string): DesignDoc {
  return { version: 1, name, parameters: [], features: [] }
}

export const BODY_COLORS = [
  '#4f8ef7',
  '#f2994a',
  '#27ae60',
  '#9b51e0',
  '#eb5757',
  '#2d9cdb',
  '#f2c94c',
  '#56ccf2',
  '#bb6bd9',
  '#6fcf97',
]
