/**
 * 未推送范围标识（v0.40，Issue #123）：由页内提交的 pushed 标志推导「未推送区」与「推送边界」。
 * 纯函数、无 DOM 依赖，供单测；commitList 据此给行加类、生成徽标。
 *
 * v0.39 是逐行挂「未推送」徽标——能看出哪些行没推送，看不出分界在哪。v0.40 改为范围表达：
 * 未推送行加淡橙底色连成一片，列表顶部连续未推送区的末行即推送边界（行底虚线 +「↑ 以上未推送」），
 * 区内其余行不再逐行挂徽标。区外的零散未推送行（多分支交错等）「以上未推送」不成立，保留逐行徽标。
 */
import type { Commit } from '../../common/models';
import type { ChipModel } from './chips';

/**
 * 推送边界行：列表顶部连续未推送区（从首行起 pushed === false）的最后一行索引。
 * 该行及其上方全部未推送——「↑ 以上未推送」只在此时成立；首行即非未推送 → -1（无边界）。
 */
export function pushBoundaryRow(commits: readonly Commit[]): number {
  if (commits.length === 0 || commits[0].pushed !== false) return -1;
  let b = 0;
  while (b + 1 < commits.length && commits[b + 1].pushed === false) b++;
  return b;
}

/** 未推送徽标文案（i18n 在 UI 层注入） */
export interface PushChipTexts {
  /** 逐行徽标「未推送」 */
  chip: string;
  chipTip: string;
  /** 边界行徽标「↑ 以上未推送」 */
  above: string;
  aboveTip: string;
}

/**
 * 第 row 行的未推送徽标模型：pushed !== false（已推送/未知）不挂。
 * boundaryRow = pushBoundaryRow(commits)：
 *   row < boundaryRow  → null（区内行由底色表达，不逐行挂）
 *   row = boundaryRow  → 边界徽标「↑ 以上未推送」
 *   row > boundaryRow  → 逐行徽标「未推送」（区外的零散未推送行）
 */
export function pushChipAt(c: Commit, row: number, boundaryRow: number, texts: PushChipTexts): ChipModel | null {
  if (c.pushed !== false) return null;
  if (row < boundaryRow) return null;
  if (row === boundaryRow) return { cls: 'gg-chip push boundary', text: texts.above, title: texts.aboveTip };
  return { cls: 'gg-chip push', text: texts.chip, title: texts.chipTip };
}
