/**
 * diff 行配对单元测试：紧邻 del+add 块 → 修改 M（含行内变化区间），
 * 纯增 A / 纯删 D；被 ctx 隔断的块不配对。
 */
import { describe, expect, it } from 'vitest';
import type { DiffLine } from '../../src/common/models';
import { pairHunkLines } from '../../src/ui/diff/pair';

const L = (kind: 'ctx' | 'add' | 'del', text: string, oldNo?: number, newNo?: number): DiffLine =>
  ({ kind, text, oldNo, newNo });

describe('pairHunkLines', () => {
  it('纯新增块 → add（A）', () => {
    const rows = pairHunkLines([L('ctx', 'a', 1, 1), L('add', 'b', undefined, 2), L('add', 'c', undefined, 3)]);
    expect(rows.map(r => r.kind)).toEqual(['ctx', 'add', 'add']);
  });

  it('纯删除块 → del（D）', () => {
    const rows = pairHunkLines([L('del', 'a', 1), L('ctx', 'b', 2, 1)]);
    expect(rows.map(r => r.kind)).toEqual(['del', 'ctx']);
  });

  it('紧邻 del+add 配对为修改，行序保持旧前新后', () => {
    const rows = pairHunkLines([L('del', 'x=1', 1), L('del', 'y=2', 2), L('add', 'x=3', undefined, 1), L('add', 'y=4', undefined, 2)]);
    expect(rows.map(r => r.kind)).toEqual(['mod-old', 'mod-old', 'mod-new', 'mod-new']);
  });

  it('修改行标出被更新的字符区间（旧行与新行各按对方夹逼）', () => {
    const rows = pairHunkLines([L('del', 'const a = 1;', 1), L('add', 'const a = 2;', undefined, 1)]);
    const [old, cur] = rows;
    expect(old.kind).toBe('mod-old');
    expect(old.chStart).toBe(10);
    expect(old.chEnd).toBe(11);   // '1'
    expect(cur.kind).toBe('mod-new');
    expect(cur.chStart).toBe(10);
    expect(cur.chEnd).toBe(11);   // '2'
  });

  it('修改行内容相同（整块重排）→ M 底色但无字符高亮区间', () => {
    const rows = pairHunkLines([L('del', 'same', 1), L('add', 'same', undefined, 1)]);
    expect(rows[0].kind).toBe('mod-old');
    expect(rows[0].chStart).toBeUndefined();
    expect(rows[1].chStart).toBeUndefined();
  });

  it('数量不等的块：成对行相邻展示，多余旧行 D / 多余新行 A', () => {
    const rows = pairHunkLines([L('del', 'a', 1), L('del', 'b', 2), L('del', 'c', 3), L('add', 'z', undefined, 1)]);
    expect(rows.map(r => r.kind)).toEqual(['mod-old', 'mod-new', 'del', 'del']);
    const rows2 = pairHunkLines([L('del', 'a', 1), L('add', 'x', undefined, 1), L('add', 'y', undefined, 2)]);
    expect(rows2.map(r => r.kind)).toEqual(['mod-old', 'mod-new', 'add']);
  });

  it('被 ctx 隔断的 del 与 add 不配对（各自 D / A）', () => {
    const rows = pairHunkLines([L('del', 'a', 1), L('ctx', 'm', 2, 1), L('add', 'b', undefined, 2)]);
    expect(rows.map(r => r.kind)).toEqual(['del', 'ctx', 'add']);
  });

  it('多个修改块互不跨越（ctx 归位正确）', () => {
    const rows = pairHunkLines([
      L('ctx', 'head', 1, 1),
      L('del', 'p=1', 2), L('add', 'p=2', undefined, 2),
      L('ctx', 'mid', 3, 3),
      L('del', 'q=1', 4), L('add', 'q=9', undefined, 4),
    ]);
    expect(rows.map(r => r.kind)).toEqual(['ctx', 'mod-old', 'mod-new', 'ctx', 'mod-old', 'mod-new']);
    expect(rows[2].chStart).toBe(2);   // 'p=1' vs 'p=2'：仅末字符
    expect(rows[2].chEnd).toBe(3);
  });
});
