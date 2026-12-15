/**
 * 启动任务分级（C1）：角标路径激活后立即异步启动（≤50ms），面板预热保持延后，
 * 提前触发/命令/焦点只执行一次，dispose 清理定时器。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BADGE_START_DELAY_MS, StartupTasks, WARMUP_DEFER_MS } from '../../src/common/startupTasks';

function makeTasks(calls: string[]): StartupTasks {
  return new StartupTasks({
    badgeDelayMs: BADGE_START_DELAY_MS,
    warmupDelayMs: WARMUP_DEFER_MS,
    startBadge: () => calls.push('badge'),
    startWarmup: () => calls.push('warmup'),
  });
}

describe('StartupTasks（C1 启动任务分级）', () => {
  afterEach(() => vi.useRealTimers());

  it('角标路径异步立即启动，不等待面板预热延后', () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const tasks = makeTasks(calls);
    tasks.schedule();
    expect(calls).toEqual([]);   // 同步激活栈不启动任务
    expect(BADGE_START_DELAY_MS).toBeLessThanOrEqual(50);
    expect(WARMUP_DEFER_MS).toBeGreaterThanOrEqual(500);
    vi.advanceTimersByTime(BADGE_START_DELAY_MS);
    expect(calls).toEqual(['badge']);
    vi.advanceTimersByTime(WARMUP_DEFER_MS - BADGE_START_DELAY_MS - 1);
    expect(calls).toEqual(['badge']);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual(['badge', 'warmup']);
  });

  it('提前触发预热（视图可见/命令/焦点）立即执行预览且两项均只执行一次', () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const tasks = makeTasks(calls);
    tasks.schedule();
    tasks.triggerAll();
    expect(calls).toEqual(['badge', 'warmup']);
    tasks.triggerAll();
    tasks.triggerWarmup();
    tasks.triggerBadge();
    vi.advanceTimersByTime(WARMUP_DEFER_MS + 1000);
    expect(calls).toEqual(['badge', 'warmup']);
  });

  it('单独提前触发预热不启动角标，反之亦然', () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const tasks = makeTasks(calls);
    tasks.schedule();
    tasks.triggerWarmup();
    expect(calls).toEqual(['warmup']);
    vi.advanceTimersByTime(BADGE_START_DELAY_MS);
    expect(calls).toEqual(['warmup', 'badge']);
    vi.advanceTimersByTime(WARMUP_DEFER_MS + 100);
    expect(calls).toEqual(['warmup', 'badge']);
  });

  it('dispose 清理未触发的定时器', () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const tasks = makeTasks(calls);
    tasks.schedule();
    tasks.dispose();
    vi.advanceTimersByTime(WARMUP_DEFER_MS + 1000);
    expect(calls).toEqual([]);
  });
});
