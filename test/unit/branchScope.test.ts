/**
 * 图形范围单测（SourceTree 样式改造）：scopeStartRefs 由 refs 快照推导 git log 起点。
 * 语义 = 范围（all/current）× 远程可见性（includeRemote，缺省 true）正交：
 * all+远程 → null（--all）/ all+仅本地 → 本地分支全名 /
 * current+远程 → 当前分支+仍存在的上游 / current+仅本地 → 仅当前分支；
 * ref 精选直通；旧值 'local' 不命中任何分支 → 按 all 处理。
 */
import { describe, expect, it } from 'vitest';
import { scopeStartRefs, buildRefTree, type RawRef } from '../../src/git/parse';

const B = (name: string, upstream?: string) => ({ name, fullName: 'refs/heads/' + name, upstream });

const REMOTES = new Set(['refs/remotes/origin/main', 'refs/remotes/origin/feature/x']);

describe('scopeStartRefs：ref 精选直通（现状语义不变）', () => {
  it('ref 非空时忽略 scopeMode/includeRemote，直通该 ref', () => {
    expect(scopeStartRefs([B('main')], REMOTES, 'main', { ref: 'refs/remotes/origin/feature/x', scopeMode: 'current', includeRemote: false }))
      .toEqual(['refs/remotes/origin/feature/x']);
    expect(scopeStartRefs([], new Set(), undefined, { ref: 'v1.0.0', scopeMode: 'all' }))
      .toEqual(['v1.0.0']);
  });
});

describe('scopeStartRefs：all + includeRemote=false = 仅本地分支（不含上游）', () => {
  it('收集全部分支全名，上游一律不加入', () => {
    const out = scopeStartRefs(
      [B('main', 'origin/main'), B('feature/x', 'origin/feature/x'), B('local-only')],
      REMOTES, 'main', { ref: null, scopeMode: 'all', includeRemote: false },
    )!;
    expect(out).toContain('refs/heads/main');
    expect(out).toContain('refs/heads/feature/x');
    expect(out).toContain('refs/heads/local-only');
    expect(out.some(r => r.startsWith('refs/remotes/'))).toBe(false);
  });

  it('空仓库无分支 → null（回退 --all）', () => {
    expect(scopeStartRefs([], new Set(), undefined, { ref: null, scopeMode: 'all', includeRemote: false })).toBeNull();
  });
});

describe('scopeStartRefs：current = 当前分支，远程可见时附带上游', () => {
  it('includeRemote=true（含缺省）：HEAD 分支 + 仍存在的上游', () => {
    expect(scopeStartRefs([B('main', 'origin/main')], REMOTES, 'main', { ref: null, scopeMode: 'current' }))
      .toEqual(['refs/heads/main', 'refs/remotes/origin/main']);
    expect(scopeStartRefs([B('main', 'origin/main')], REMOTES, 'main', { ref: null, scopeMode: 'current', includeRemote: true }))
      .toEqual(['refs/heads/main', 'refs/remotes/origin/main']);
  });

  it('includeRemote=false：仅当前分支（即使有上游）', () => {
    expect(scopeStartRefs([B('main', 'origin/main')], REMOTES, 'main', { ref: null, scopeMode: 'current', includeRemote: false }))
      .toEqual(['refs/heads/main']);
  });

  it('HEAD 分支无上游：仅本地分支', () => {
    expect(scopeStartRefs([B('dev')], REMOTES, 'dev', { ref: null, scopeMode: 'current' }))
      .toEqual(['refs/heads/dev']);
  });

  it('上游指向已 prune 的远端分支时剔除（防 unknown revision）', () => {
    expect(scopeStartRefs([B('main', 'origin/gone')], REMOTES, 'main', { ref: null, scopeMode: 'current' }))
      .toEqual(['refs/heads/main']);
  });

  it('detached HEAD → HEAD（UI 侧另行提示）', () => {
    expect(scopeStartRefs([B('main')], REMOTES, undefined, { ref: null, scopeMode: 'current', includeRemote: true }))
      .toEqual(['HEAD']);
    expect(scopeStartRefs([B('main')], REMOTES, undefined, { ref: null, scopeMode: 'current', includeRemote: false }))
      .toEqual(['HEAD']);
  });

  it('HEAD 分支不在 branches 快照（竞态兜底）：按短名拼全限定', () => {
    expect(scopeStartRefs([B('other')], REMOTES, 'main', { ref: null, scopeMode: 'current' }))
      .toEqual(['refs/heads/main']);
  });
});

describe('scopeStartRefs：all + 远程可见（含缺省/旧值降级）→ null（--all）', () => {
  it('includeRemote 缺省/true 且 scopeMode=all 均返回 null', () => {
    expect(scopeStartRefs([B('main')], REMOTES, 'main', { ref: null, scopeMode: 'all' })).toBeNull();
    expect(scopeStartRefs([B('main')], REMOTES, 'main', { ref: null })).toBeNull();
    expect(scopeStartRefs([B('main')], REMOTES, 'main', { ref: null, scopeMode: 'all', includeRemote: true })).toBeNull();
  });

  it("旧值 'local' 不命中任何分支 → 按 all 处理（宿主已归一化，此处仅兜底）", () => {
    expect(scopeStartRefs([B('main')], REMOTES, 'main', { ref: null, scopeMode: 'local' })).toBeNull();
    expect(scopeStartRefs([B('main')], REMOTES, 'main', { ref: null, scopeMode: 'local', includeRemote: false }))
      .toEqual(['refs/heads/main']);
  });
});

describe('buildRefTree：origin/HEAD 符号引用过滤（实机测试暴露的既有缺陷）', () => {
  it("git 的 refname:short 把 refs/remotes/origin/HEAD 剥成 'origin'——按全名过滤，不产生无意义 origin 行", () => {
    const refs: RawRef[] = [
      { prefix: 'refs/heads/', fullName: 'refs/heads/main', sha: 'a1', short: 'main' },
      { prefix: 'refs/remotes/', fullName: 'refs/remotes/origin/HEAD', sha: 'a1', short: 'origin' },   // 实测 git 2.49 输出
      { prefix: 'refs/remotes/', fullName: 'refs/remotes/origin/main', sha: 'a1', short: 'origin/main' },
    ];
    const { branches, remotes } = buildRefTree(refs, 'main');
    expect(branches).toHaveLength(1);
    expect(remotes).toHaveLength(1);
    expect(remotes[0]!.branches.map(b => b.name)).toEqual(['origin/main']);   // 无 'origin' 行
  });
});
