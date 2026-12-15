/**
 * 返工验证（C2/C4 真实 git 集成测试，GITGRAPH_SMOKE=1 启用）：
 * - 会话内 git init 新建仓库：发现缓存 TTL 过期后可重新发现（F3）；
 * - 粗扫（-unormal）与精确扫描（-uall）口径：无折叠未跟踪目录时脏数一致；
 *   有折叠未跟踪目录时粗扫给出下界且需精确扫描（C2）。
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { GitExecutor } from '../../src/git/executor';
import { DISCOVER_TTL_MS, invalidateSharedDiscover, sharedDiscoverRepos } from '../../src/git/discovery';
import { parseStatusZ } from '../../src/git/parse';
import { hasCollapsedUntrackedDir } from '../../src/git/statusScan';

const enabled = !!process.env.GITGRAPH_SMOKE && spawnSync('git', ['--version']).status === 0;

describe.skipIf(!enabled)('启动性能返工（C2/C4 真实 git）', () => {
  const exec = new GitExecutor('git');
  const bases: string[] = [];
  const folder = (p: string) => ({ uri: { fsPath: p } });

  afterAll(() => {
    invalidateSharedDiscover();
    for (const b of bases) { try { fs.rmSync(b, { recursive: true, force: true }); } catch { /* 尽力而为 */ } }
  });

  function mkTmp(prefix: string): string {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    bases.push(dir);
    return dir;
  }

  it('会话内 git init：显式失效或 TTL 过期后重新发现新仓库', async () => {
    invalidateSharedDiscover();
    const ws = mkTmp('gg-discover-');
    const t0 = 1000;
    expect(await sharedDiscoverRepos(exec, [folder(ws)], '', { now: t0 })).toEqual([]);
    await exec.run(ws, ['init']);
    // TTL 内缓存仍命中旧结果
    expect(await sharedDiscoverRepos(exec, [folder(ws)], '', { now: t0 + 1000 })).toEqual([]);
    // TTL 过期 → 重新探测发现新仓库
    const found = await sharedDiscoverRepos(exec, [folder(ws)], '', { now: t0 + DISCOVER_TTL_MS + 1 });
    expect(found).toHaveLength(1);
    expect(fs.realpathSync(found[0].root)).toBe(fs.realpathSync(ws));
  });

  it('显式 invalidateSharedDiscover 后立即重新发现新仓库', async () => {
    invalidateSharedDiscover();
    const ws = mkTmp('gg-discover2-');
    expect(await sharedDiscoverRepos(exec, [folder(ws)], '')).toEqual([]);
    await exec.run(ws, ['init']);
    invalidateSharedDiscover();
    const found = await sharedDiscoverRepos(exec, [folder(ws)], '');
    expect(found).toHaveLength(1);
  });

  it('无折叠未跟踪目录时 -unormal 脏数与 -uall 逐文件口径一致', async () => {
    const repo = mkTmp('gg-status-a-');
    await exec.run(repo, ['init']);
    await exec.run(repo, ['config', 'user.name', 'T']);
    await exec.run(repo, ['config', 'user.email', 't@t.cn']);
    fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
    await exec.run(repo, ['add', 'base.txt']);
    await exec.run(repo, ['commit', '-m', 'init']);
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'x\n');
    const normal = parseStatusZ((await exec.run(repo, ['status', '--porcelain=v1', '-z', '-b', '--untracked-files=normal'])).stdout);
    const all = parseStatusZ((await exec.run(repo, ['status', '--porcelain=v1', '-z', '-b', '--untracked-files=all'])).stdout);
    expect(hasCollapsedUntrackedDir(normal.entries)).toBe(false);
    expect(normal.info.dirtyCount).toBe(1);
    expect(all.info.dirtyCount).toBe(1);
  });

  it('存在折叠未跟踪目录时粗扫给出下界并标记需精确扫描，-uall 逐文件计数', async () => {
    const repo = mkTmp('gg-status-b-');
    await exec.run(repo, ['init']);
    await exec.run(repo, ['config', 'user.name', 'T']);
    await exec.run(repo, ['config', 'user.email', 't@t.cn']);
    fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
    await exec.run(repo, ['add', 'base.txt']);
    await exec.run(repo, ['commit', '-m', 'init']);
    fs.mkdirSync(path.join(repo, 'newdir', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'newdir', 'a.txt'), '1\n');
    fs.writeFileSync(path.join(repo, 'newdir', 'b.txt'), '2\n');
    fs.writeFileSync(path.join(repo, 'newdir', 'sub', 'c.txt'), '3\n');
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'x\n');
    const normal = parseStatusZ((await exec.run(repo, ['status', '--porcelain=v1', '-z', '-b', '--untracked-files=normal'])).stdout);
    const all = parseStatusZ((await exec.run(repo, ['status', '--porcelain=v1', '-z', '-b', '--untracked-files=all'])).stdout);
    expect(hasCollapsedUntrackedDir(normal.entries)).toBe(true);
    expect(normal.info.dirtyCount).toBe(2);   // newdir/ + untracked.txt（下界）
    expect(all.info.dirtyCount).toBe(4);      // 逐文件口径
  });
});
