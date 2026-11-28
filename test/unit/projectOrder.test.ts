/**
 * 工程拖拽排序纯函数单元测试（v0.38）：applyProjectOrder = 按 ids 优先、
 * 未知 id 忽略、缺漏项原相对顺序垫底——宿主 globalState 与 webview 乐观重排共用，
 * 保证两端对同一 ids 产生一致顺序。
 */
import { describe, expect, it } from 'vitest';
import { applyProjectOrder } from '../../src/common/projects';

const P = (id: string) => ({ id });

describe('applyProjectOrder', () => {
  it('全量 ids：按传入顺序重排', () => {
    const list = [P('a'), P('b'), P('c'), P('d')];
    const out = applyProjectOrder(list, ['c', 'a', 'd', 'b']);
    expect(out.map(p => p.id)).toEqual(['c', 'a', 'd', 'b']);
  });

  it('ids 缺漏：缺漏项按原相对顺序垫底（外部新加的工程不丢失）', () => {
    const list = [P('a'), P('b'), P('c'), P('d'), P('e')];
    const out = applyProjectOrder(list, ['d', 'b']);
    expect(out.map(p => p.id)).toEqual(['d', 'b', 'a', 'c', 'e']);
  });

  it('未知 id：忽略不报错（webview 顺序与 globalState 并发不一致）', () => {
    const list = [P('a'), P('b')];
    const out = applyProjectOrder(list, ['x', 'b', 'y', 'a']);
    expect(out.map(p => p.id)).toEqual(['b', 'a']);
  });

  it('重复 id：只取一次', () => {
    const list = [P('a'), P('b')];
    const out = applyProjectOrder(list, ['b', 'b', 'a']);
    expect(out.map(p => p.id)).toEqual(['b', 'a']);
  });

  it('空/无效 ids：原序返回（拖回原位等价无操作）', () => {
    const list = [P('a'), P('b'), P('c')];
    expect(applyProjectOrder(list, []).map(p => p.id)).toEqual(['a', 'b', 'c']);
    expect(applyProjectOrder(list, ['x', 'y']).map(p => p.id)).toEqual(['a', 'b', 'c']);
  });

  it('ids 即当前顺序：逐项引用相等（宿主可据此跳过落盘）', () => {
    const list = [P('a'), P('b'), P('c')];
    const out = applyProjectOrder(list, ['a', 'b', 'c']);
    expect(out.every((p, i) => p === list[i])).toBe(true);
  });

  it('返回新数组、不修改入参', () => {
    const list = [P('a'), P('b')];
    const out = applyProjectOrder(list, ['b', 'a']);
    expect(list.map(p => p.id)).toEqual(['a', 'b']);
    expect(out).not.toBe(list);
  });
});
