/**
 * 共享仓库发现（T3）：树与面板共用一次 discover，in-flight 去重 + 成功缓存 + 显式失效。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidateSharedDiscover, sharedDiscoverRepos } from '../../src/git/discovery';

const folder = (p: string) => ({ uri: { fsPath: p } });

function fakeExec(map: Record<string, string>) {
  const run = vi.fn(async (cwd: string) => {
    const root = map[cwd];
    if (root === undefined) throw new Error('not a repo');
    return { stdout: root + '\n', exitCode: 0, stderr: '' };
  });
  return { run } as any;
}

describe('sharedDiscoverRepos（T3）', () => {
  beforeEach(() => invalidateSharedDiscover());

  it('并发调用只探测一次（in-flight 去重）', async () => {
    const exec = fakeExec({ 'C:/ws/a': 'C:/ws/a' });
    const folders = [folder('C:/ws/a')];
    const [r1, r2] = await Promise.all([
      sharedDiscoverRepos(exec, folders, ''),
      sharedDiscoverRepos(exec, folders, ''),
    ]);
    expect(exec.run).toHaveBeenCalledTimes(1);
    expect(r1).toEqual(r2);
    expect(r1).toHaveLength(1);
  });

  it('成功后命中缓存：再次调用不再探测', async () => {
    const exec = fakeExec({ 'C:/ws/a': 'C:/ws/a' });
    const folders = [folder('C:/ws/a')];
    const first = await sharedDiscoverRepos(exec, folders, '');
    const second = await sharedDiscoverRepos(exec, folders, '');
    expect(exec.run).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
  });

  it('invalidateSharedDiscover 后重新探测', async () => {
    const exec = fakeExec({ 'C:/ws/a': 'C:/ws/a' });
    const folders = [folder('C:/ws/a')];
    await sharedDiscoverRepos(exec, folders, '');
    invalidateSharedDiscover();
    await sharedDiscoverRepos(exec, folders, '');
    expect(exec.run).toHaveBeenCalledTimes(2);
  });

  it('工作区根列表不同 → 不同缓存键', async () => {
    const exec = fakeExec({ 'C:/ws/a': 'C:/ws/a', 'C:/ws/b': 'C:/ws/b' });
    await sharedDiscoverRepos(exec, [folder('C:/ws/a')], '');
    await sharedDiscoverRepos(exec, [folder('C:/ws/b')], '');
    expect(exec.run).toHaveBeenCalledTimes(2);
  });

  it('configured gitPath 变化 → 不同缓存键（配置失效语义）', async () => {
    const exec = fakeExec({ 'C:/ws/a': 'C:/ws/a' });
    const folders = [folder('C:/ws/a')];
    await sharedDiscoverRepos(exec, folders, '');
    await sharedDiscoverRepos(exec, folders, 'C:/git/git.exe');
    expect(exec.run).toHaveBeenCalledTimes(2);
  });

  it('非仓库工作区返回空列表且可缓存', async () => {
    const exec = fakeExec({});
    const folders = [folder('C:/ws/none')];
    expect(await sharedDiscoverRepos(exec, folders, '')).toEqual([]);
    expect(await sharedDiscoverRepos(exec, folders, '')).toEqual([]);
    expect(exec.run).toHaveBeenCalledTimes(1);
  });
});
