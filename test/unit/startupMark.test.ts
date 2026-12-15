/**
 * 启动阶段时间戳（C3）：统一 [startup] 输出格式、相对耗时与 sink 隔离。
 */
import { describe, expect, it } from 'vitest';
import * as startupMarkModule from '../../src/common/startupMark';
import { formatStartupMark, resetStartupClock, setStartupSink, startupMark } from '../../src/common/startupMark';

describe('startupMark（C3 启动阶段时间戳）', () => {
  it('格式包含 [startup]、相对耗时、标签与键值（忽略 undefined 字段）', () => {
    expect(formatStartupMark('discovery done', { repos: 2, ms: 15 }, 123)).toBe('[startup] +123ms discovery done repos=2 ms=15');
    expect(formatStartupMark('activation', undefined, 0)).toBe('[startup] +0ms activation');
    expect(formatStartupMark('status done', { root: 'C:/ws/a', dirty: 3, branch: undefined }, 50)).toBe('[startup] +50ms status done root=C:/ws/a dirty=3');
  });

  it('无 sink 时静默；设置 sink 后输出相对时间', () => {
    const lines: string[] = [];
    startupMark('before sink', { x: 1 });
    setStartupSink(line => lines.push(line));
    resetStartupClock(1000);
    startupMark('badge set', { value: 3 }, 1250);
    setStartupSink(undefined);
    expect(lines).toEqual(['[startup] +250ms badge set value=3']);
  });

  it('sink 抛错不影响业务', () => {
    setStartupSink(() => { throw new Error('boom'); });
    expect(() => startupMark('activation', undefined, 10)).not.toThrow();
    setStartupSink(undefined);
  });

  it('beginStartup 先注册 sink 再记录 activation，首行不丢失且同一时钟基准（CR-07）', () => {
    const lines: string[] = [];
    resetStartupClock(123);
    setStartupSink(undefined);   // 模拟激活前无 sink：旧写法先打点会被静默丢弃
    const begin = (startupMarkModule as any).beginStartup as ((attach: (line: string) => void, now?: number) => void) | undefined;
    expect(typeof begin).toBe('function');
    begin!((line: string) => lines.push(line), 5000);
    expect(lines).toEqual(['[startup] +0ms activation']);
    startupMark('badge set', { value: 1 }, 5250);
    setStartupSink(undefined);
    expect(lines).toEqual(['[startup] +0ms activation', '[startup] +250ms badge set value=1']);
  });
});
