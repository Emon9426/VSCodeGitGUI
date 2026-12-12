/**
 * 状态扫描调度与短期缓存（T5/T6）：并发上限、TTL 命中、force 旁路、in-flight 去重、
 * 单仓失败隔离、共享缓存读写与规范化。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  StatusScanScheduler,
  invalidateStatus,
  readStatus,
  recordStatus,
  sharedStatusRun,
  type StatusSummary,
} from '../../src/git/statusScan';

const info = (dirtyCount = 0, branch = 'main'): StatusSummary => ({ detached: false, branch, dirtyCount });

describe('status 短期缓存', () => {
  beforeEach(() => invalidateStatus());

  it('TTL 内命中，超时后失效', () => {
    recordStatus('C:/ws/a', info(2), 1000);
    expect(readStatus('C:/ws/a', 3000, 2000)).toEqual(info(2));
    expect(readStatus('C:/ws/a', 3000, 4001)).toBeUndefined();
  });

  it('路径分隔符/尾斜杠规范化后同一键；invalidateStatus 清空', () => {
    recordStatus('C:\\ws\\a\\', info(1), 1000);
    expect(readStatus('C:/ws/a', 3000, 1500)).toEqual(info(1));
    invalidateStatus();
    expect(readStatus('C:/ws/a', 3000, 1500)).toBeUndefined();
  });
});

describe('sharedStatusRun（T6 原始输出单飞）', () => {
  it('同一仓库并发请求合并为一次 git status 进程', async () => {
    let release!: (v: string) => void;
    const run = vi.fn(() => new Promise<string>(r => { release = r; }));
    const p1 = sharedStatusRun('C:/ws/a', run);
    const p2 = sharedStatusRun('C:/ws/a', run);
    expect(run).toHaveBeenCalledTimes(1);
    release('raw');
    await expect(p1).resolves.toBe('raw');
    await expect(p2).resolves.toBe('raw');
  });

  it('完成后释放单飞，后续请求重新执行；失败不缓存', async () => {
    const run = vi.fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce('ok1')
      .mockResolvedValueOnce('ok2');
    await expect(sharedStatusRun('C:/ws/b', run)).rejects.toThrow('boom');
    await expect(sharedStatusRun('C:/ws/b', run)).resolves.toBe('ok1');
    await expect(sharedStatusRun('C:/ws/b', run)).resolves.toBe('ok2');
    expect(run).toHaveBeenCalledTimes(3);
  });
});

describe('StatusScanScheduler', () => {
  beforeEach(() => invalidateStatus());

  it('TTL 内命中缓存，不启动扫描', async () => {
    recordStatus('C:/ws/a', info(3), 1000);
    const scan = vi.fn(async () => info(9));
    const s = new StatusScanScheduler(scan, { ttlMs: 3000, now: () => 2000 });
    await expect(s.scanRepo('C:/ws/a')).resolves.toEqual(info(3));
    expect(scan).not.toHaveBeenCalled();
  });

  it('force 绕过缓存', async () => {
    recordStatus('C:/ws/a', info(3), 1000);
    const scan = vi.fn(async () => info(4));
    const s = new StatusScanScheduler(scan, { ttlMs: 3000, now: () => 2000 });
    await expect(s.scanRepo('C:/ws/a', true)).resolves.toEqual(info(4));
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it('同一仓库并发扫描合并为一次（in-flight 去重）', async () => {
    let release!: (v: StatusSummary) => void;
    const scan = vi.fn(() => new Promise<StatusSummary>(r => { release = r; }));
    const s = new StatusScanScheduler(scan, { ttlMs: 0 });
    const p1 = s.scanRepo('C:/ws/a', true);
    const p2 = s.scanRepo('C:/ws/a', true);
    expect(scan).toHaveBeenCalledTimes(1);
    release(info(5));
    await expect(p1).resolves.toEqual(info(5));
    await expect(p2).resolves.toEqual(info(5));
  });

  it('scanMany 遵守并发上限并对每个仓库回调', async () => {
    let active = 0;
    let max = 0;
    const scan = async (): Promise<StatusSummary> => {
      active++;
      max = Math.max(max, active);
      await new Promise(r => setTimeout(r, 5));
      active--;
      return info(0);
    };
    const s = new StatusScanScheduler(scan, { concurrency: 2, ttlMs: 0 });
    const got: string[] = [];
    await s.scanMany(['a', 'b', 'c', 'd', 'e'], root => got.push(root), { force: true });
    expect(max).toBeLessThanOrEqual(2);
    expect(got.sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('scanMany 对重复仓库去重，单仓失败不打断其它仓库', async () => {
    const scan = vi.fn(async (root: string) => {
      if (root === 'bad') throw new Error('boom');
      return info(1);
    });
    const s = new StatusScanScheduler(scan, { ttlMs: 0 });
    const got: string[] = [];
    await s.scanMany(['a', 'a', 'bad', 'b'], root => got.push(root), { force: true });
    expect(got.sort()).toEqual(['a', 'b']);
  });
});
