/**
 * v0.39 远端推送状态单测：applyPushFlags——命中未推送集合 → pushed=false（本地独有），其余 true。
 * （未推送徽标模型的用例自 v0.40 起迁至 pushMark.test.ts——范围样式区分边界行/逐行两种形态）
 */
import { describe, expect, it } from 'vitest';
import { applyPushFlags } from '../../src/git/pushState';
import type { Commit } from '../../src/common/models';

const C = (sha: string, pushed?: boolean): Commit => ({ sha, pushed } as unknown as Commit);

describe('applyPushFlags', () => {
  it('命中集合 → false（未推送）；其余 → true（已推送）', () => {
    const a = C('aaa'), b = C('bbb'), c = C('ccc');
    applyPushFlags([a, b, c], new Set(['bbb']));
    expect(a.pushed).toBe(true);
    expect(b.pushed).toBe(false);
    expect(c.pushed).toBe(true);
  });

  it('空集合（远端同源）→ 全部已推送', () => {
    const a = C('aaa'), b = C('bbb');
    applyPushFlags([a, b], new Set());
    expect(a.pushed).toBe(true);
    expect(b.pushed).toBe(true);
  });

  it('覆盖旧值：上一轮标记为未推送的提交，推送后重标为 true', () => {
    const a = C('aaa', false);
    applyPushFlags([a], new Set());
    expect(a.pushed).toBe(true);
  });
});
