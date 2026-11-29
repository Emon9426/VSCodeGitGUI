/**
 * v0.40 未推送范围标识单测（Issue #123）：
 * - pushBoundaryRow：顶部连续未推送区的末行；首行非未推送 / 空列表 → -1（无边界）
 * - pushChipAt：边界行「↑ 以上未推送」/ 区内其余行不挂 / 区外零散未推送行逐行「未推送」/ 已推送与未知不挂
 */
import { describe, expect, it } from 'vitest';
import { pushBoundaryRow, pushChipAt, type PushChipTexts } from '../../src/ui/app/pushMark';
import type { Commit } from '../../src/common/models';

const C = (sha: string, pushed?: boolean): Commit => ({ sha, pushed } as unknown as Commit);
/** 按标志序列造提交列表（列表序：首行最新）；undefined = 状态未知 */
const L = (flags: (boolean | undefined)[]): Commit[] => flags.map((p, i) => C(`c${i}`, p));
const T: PushChipTexts = { chip: '未推送', chipTip: 'tip-chip', above: '↑ 以上未推送', aboveTip: 'tip-above' };

describe('pushBoundaryRow 推送边界行', () => {
  it('顶部连续未推送区的末行（最旧的未推送提交）', () => {
    expect(pushBoundaryRow(L([false, false, true, true]))).toBe(1);
    expect(pushBoundaryRow(L([false, false, false]))).toBe(2);   // 全部未推送：边界在列表末行
  });

  it('仅首行未推送 → 边界 0', () => {
    expect(pushBoundaryRow(L([false, true, true]))).toBe(0);
  });

  it('首行即已推送 → 无边界（即使更下方有零散未推送行）', () => {
    expect(pushBoundaryRow(L([true, false, false]))).toBe(-1);
    expect(pushBoundaryRow(L([true, true, false]))).toBe(-1);
  });

  it('状态未知（无远程跟踪分支）与空列表 → 无边界', () => {
    expect(pushBoundaryRow(L([undefined, undefined]))).toBe(-1);
    expect(pushBoundaryRow([])).toBe(-1);
  });
});

describe('pushChipAt 未推送徽标模型', () => {
  it('边界行 → 「↑ 以上未推送」（boundary 类）', () => {
    expect(pushChipAt(C('a', false), 1, 1, T)).toEqual({ cls: 'gg-chip push boundary', text: '↑ 以上未推送', title: 'tip-above' });
  });

  it('区内其余行（row < boundaryRow）→ 不挂（由行底色表达）', () => {
    expect(pushChipAt(C('a', false), 0, 2, T)).toBeNull();
    expect(pushChipAt(C('a', false), 1, 2, T)).toBeNull();
  });

  it('区外零散未推送行（row > boundaryRow，含无边界 -1）→ 逐行「未推送」', () => {
    expect(pushChipAt(C('a', false), 2, 1, T)).toEqual({ cls: 'gg-chip push', text: '未推送', title: 'tip-chip' });
    expect(pushChipAt(C('a', false), 0, -1, T)).toEqual({ cls: 'gg-chip push', text: '未推送', title: 'tip-chip' });
  });

  it('已推送 / 状态未知 → 不挂（无噪音）', () => {
    expect(pushChipAt(C('a', true), 0, 0, T)).toBeNull();
    expect(pushChipAt(C('a'), 0, -1, T)).toBeNull();
  });
});
