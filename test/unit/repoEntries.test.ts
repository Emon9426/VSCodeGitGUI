/** 侧栏条目模型（T5/T4）：两阶段渲染的列表先行、逐仓补状态、仓库级增量更新与角标总和。 */
import { describe, expect, it } from 'vitest';
import { RepoEntriesModel } from '../../src/common/repoEntries';
import type { RepoMeta } from '../../src/common/models';

const meta = (id: string, root: string, name = id): RepoMeta => ({ id, root, name });

describe('RepoEntriesModel', () => {
  it('reset 按发现顺序先出列表（分支/脏数暂缺）', () => {
    const m = new RepoEntriesModel();
    m.reset([meta('a', 'C:/ws/a'), meta('b', 'C:/ws/b')]);
    expect(m.entries.map(e => e.meta.id)).toEqual(['a', 'b']);
    expect(m.entries[0].branch).toBeUndefined();
    expect(m.totalDirty()).toBe(0);
  });

  it('applyStatus 只更新对应仓库并累计角标，未知根忽略', () => {
    const m = new RepoEntriesModel();
    m.reset([meta('a', 'C:/ws/a'), meta('b', 'C:/ws/b')]);
    expect(m.applyStatus('C:/ws/a', { branch: 'main', detached: false, dirtyCount: 2 })).toBe(true);
    expect(m.entries[0]).toMatchObject({ branch: 'main', detached: false, dirty: 2 });
    expect(m.entries[1].dirty).toBeUndefined();
    expect(m.totalDirty()).toBe(2);
    expect(m.applyStatus('C:/ws/none', { detached: false, dirtyCount: 9 })).toBe(false);
    expect(m.totalDirty()).toBe(2);
  });

  it('updateRepo 按 repoId 增量更新；detached 清除分支', () => {
    const m = new RepoEntriesModel();
    m.reset([meta('a', 'C:/ws/a')]);
    expect(m.updateRepo({ repoId: 'a', dirtyCount: 3, branch: 'dev', detached: false })).toBe(true);
    expect(m.entries[0]).toMatchObject({ branch: 'dev', detached: false, dirty: 3 });
    expect(m.updateRepo({ repoId: 'a', dirtyCount: 1, detached: true })).toBe(true);
    expect(m.entries[0]).toMatchObject({ branch: undefined, detached: true, dirty: 1 });
    expect(m.updateRepo({ repoId: 'missing', dirtyCount: 5 })).toBe(false);
    expect(m.totalDirty()).toBe(1);
  });

  it('reset 保留同根旧值（分支/脏数不清零），新增/移除仓库正确增删（C5/CR-03）', () => {
    const m = new RepoEntriesModel();
    m.reset([meta('a', 'C:/ws/a'), meta('b', 'C:/ws/b')]);
    m.applyStatus('C:/ws/a', { branch: 'main', detached: false, dirtyCount: 4 });
    m.applyStatus('C:/ws/b', { branch: 'dev', detached: false, dirtyCount: 2 });
    expect(m.totalDirty()).toBe(6);
    m.reset([meta('a', 'C:/ws/a'), meta('c', 'C:/ws/c')]);
    expect(m.entries.map(e => e.meta.id)).toEqual(['a', 'c']);
    expect(m.entries[0]).toMatchObject({ branch: 'main', detached: false, dirty: 4 });
    expect(m.entries[1].dirty).toBeUndefined();
    expect(m.totalDirty()).toBe(4);
  });
});
