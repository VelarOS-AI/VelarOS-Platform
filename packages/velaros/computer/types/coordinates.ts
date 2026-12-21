/** 坐标解析的中间结果：只在单元内部用，不出单元。 */

import type { ComputerCoordinateSpace, ComputerClickInput } from './computer.js'

/**
 * 入参核对后的规范坐标：`screen` 别名已经归一成 `primary-display`，
 * 回执投影与运行时选项只处理这三个规范坐标空间。
 */
export type CanonicalComputerPoint =
  | { x: number; y: number; snapshotId: string; coordinateSpace: 'primary-display' }
  | { x: number; y: number; snapshotId: string; coordinateSpace: 'window' }
  | { x: number; y: number; coordinateSpace: 'global' }

/** 点击入参核对后的规范形状。 */
export type CanonicalComputerClickInput = CanonicalComputerPoint & {
  button?: ComputerClickInput['button']
  count?: ComputerClickInput['count']
}

/** 一次移动或点击最后落在哪：换算好的全局坐标、模型给的那组坐标，以及回执要带上的显示器与截图绑定。 */
export interface ResolvedComputerPoint {
  x: number
  y: number
  localX: number
  localY: number
  coordinateSpace: ComputerCoordinateSpace
  displayId?: number
  snapshotId?: string
}
