/**
 * createPump 单元测试（Issue #109）：合并去抖 + 必达语义。
 *
 * 必达请求（force=true）保证「在它之后至少有一轮以 force 执行」，无论它落在：
 * 空闲时、普通轮在途期间、必达轮在途期间；普通请求不打断、不升级。
 * 落在在途轮期间的必达请求留给紧随其后的一轮——在途那一轮可能是很久之前就开始算的，不能替它背书。
 * 计算出错不让必达请求丢失：该必达的那一轮失败、或在途那一轮失败时它已到达，下一次请求先补一轮必达。
 */
import { describe, expect, it } from 'vitest';
import { createPump } from '../../src/webview/workPump';

/** 受控的 run：记下每次调用的 force，返回由测试手动完成的 Promise */
function rig(failFirst = false) {
  const calls: boolean[] = [];
  const pendings: Array<() => void> = [];
  const pump = createPump<string>((force) => {
    calls.push(force);
    if (failFirst && calls.length === 1) return Promise.reject(new Error('boom'));
    return new Promise<string>(resolve => { pendings.push(() => resolve('v' + calls.length)); });
  });
  return { pump, calls, done: () => { pendings.shift()?.(); }, pending: () => pendings.length };
}
const tick = () => new Promise<void>(r => setTimeout(r, 0));

describe('createPump（Issue #109）', () => {
  it('普通请求合并去抖：在途期间的请求只触发「结束后再跑一轮」，且那一轮不是必达', async () => {
    const t = rig();
    const p = t.pump();
    t.pump();
    t.pump();
    await tick();
    expect(t.calls).toEqual([false]);       // 三次请求、一次在途计算
    t.done();
    await tick();
    expect(t.calls).toEqual([false, false]);   // 尾随一轮（普通）
    t.done();
    await expect(p).resolves.toBe('v2');    // 所有等待者拿到最后一轮的结果
    expect(t.pending()).toBe(0);
  });

  it('必达请求落在普通轮在途期间：尾随一轮以 force 执行', async () => {
    const t = rig();
    const p = t.pump();
    t.pump(true);
    await tick();
    expect(t.calls).toEqual([false]);
    t.done();
    await tick();
    expect(t.calls).toEqual([false, true]);
    t.done();
    await expect(p).resolves.toBe('v2');
  });

  it('首个请求就是必达：首轮 force；在途期间的普通请求不打断它，尾随轮回到普通', async () => {
    const t = rig();
    const p = t.pump(true);
    t.pump();
    await tick();
    expect(t.calls).toEqual([true]);
    t.done();
    await tick();
    expect(t.calls).toEqual([true, false]);
    t.done();
    await expect(p).resolves.toBe('v2');
  });

  it('必达请求落在必达轮在途期间：再补一轮必达（那一轮在它之前就开始了）', async () => {
    const t = rig();
    const p = t.pump(true);
    t.pump(true);
    await tick();
    expect(t.calls).toEqual([true]);
    t.done();
    await tick();
    expect(t.calls).toEqual([true, true]);
    t.done();
    await expect(p).resolves.toBe('v2');
  });

  it('连续两轮普通尾随里夹一次必达：必达只作用一轮，不向后传染', async () => {
    const t = rig();
    const p = t.pump();
    t.pump();
    await tick();
    t.done();                 // 第 2 轮（普通）开始
    await tick();
    t.pump();
    t.pump(true);
    t.done();                 // 第 3 轮（必达）开始
    await tick();
    t.pump();                 // 第 3 轮在途期间的普通请求 → 第 4 轮普通
    t.done();
    await tick();
    expect(t.calls).toEqual([false, false, true, false]);
    t.done();
    await expect(p).resolves.toBe('v4');
  });

  it('计算抛错：异常传给等待者；没有必达请求牵涉其中时，下一次请求按普通轮执行', async () => {
    const t = rig(true);
    await expect(t.pump()).rejects.toThrow('boom');
    const p = t.pump();
    await tick();
    expect(t.calls).toEqual([false, false]);
    t.done();
    await expect(p).resolves.toBe('v2');
  });

  it('必达轮失败：必达请求不丢，下一次请求（哪怕自身是普通请求）先补一轮必达', async () => {
    const t = rig(true);
    await expect(t.pump(true)).rejects.toThrow('boom');
    const p = t.pump();
    await tick();
    expect(t.calls).toEqual([true, true]);   // 补偿轮必达
    t.done();
    await expect(p).resolves.toBe('v2');
  });

  it('普通轮失败时在途到达的必达请求同样不丢', async () => {
    const t = rig(true);
    const p = t.pump();
    const observed = p.catch(() => undefined);
    t.pump(true);
    await tick();
    await observed;                          // 第一轮（普通）抛错
    const p2 = t.pump();
    await tick();
    expect(t.calls).toEqual([false, true]);
    t.done();
    await expect(p2).resolves.toBe('v2');
  });
});
