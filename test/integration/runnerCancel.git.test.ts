/**
 * 取消 / 看门狗终止「卡在网络连接里」的 op（Issue #146，GITGRAPH_SMOKE=1 启用）。
 *
 * git 的网络辅助进程（git-remote-https / remote-curl）继承父进程的 stdio 句柄：只 kill 父进程时
 * Node 的 'close' 事件要等它退出才触发（卡在连接里时最长等到自身超时），期间操作不落定、
 * 网络模态挂着、网络道队列被占——「取消」看起来没反应。
 *
 * 用一个只接受 TCP 连接、永不应答的本地远端复现「卡在连接里」，断言：
 *  - 取消后 op 在 3 秒内按「已取消」落定，网络道随即空闲（修复前要等辅助子进程自己超时）；
 *  - 无输出看门狗到点立即按停滞失败。
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { GitExecutor } from '../../src/git/executor';
import { OpRunner } from '../../src/ops/runner';

const enabled = !!process.env.GITGRAPH_SMOKE && spawnSync('git', ['--version']).status === 0;

describe.skipIf(!enabled)('取消 / 看门狗终止卡在连接里的 op（Issue #146）', () => {
  const exec = new GitExecutor('git');
  const bases: string[] = [];
  /** 固定端口（与实机脚本同一做法：远端地址是字面量，不含运行期派生的值） */
  const PORT = 9264;
  const HOLE_URL = 'http://127.0.0.1:9264/x.git';
  let sockets = new Set<net.Socket>();
  let hole: net.Server | undefined;

  const openHole = async (): Promise<void> => {
    sockets = new Set();
    hole = net.createServer(s => { sockets.add(s); s.on('error', () => undefined); });
    await new Promise<void>(resolve => hole!.listen(PORT, '127.0.0.1', () => resolve()));
  };
  /** server.close() 要等全部连接断开才回调：先逐个销毁（顺带让孤儿辅助子进程的连接被重置而退出） */
  const closeHole = async (): Promise<void> => {
    for (const s of sockets) s.destroy();
    if (!hole) return;
    await new Promise<void>(resolve => hole!.close(() => resolve()));
    hole = undefined;
  };
  const done = (ok: boolean): string => (ok ? 'done' : 'fail');

  afterAll(async () => {
    if (hole?.listening) await closeHole().catch(() => undefined);
    for (const b of bases) { try { fs.rmSync(b, { recursive: true, force: true }); } catch { /* 尽力而为 */ } }
  });

  async function mkRepo(): Promise<string> {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-cancel-'));
    bases.push(base);
    const root = path.join(base, 'repo');
    await exec.run(base, ['init', '--initial-branch=main', root]);
    await exec.run(root, ['config', 'user.name', 'UserA']);
    await exec.run(root, ['config', 'user.email', 'a@t.cn']);
    await exec.run(root, ['commit', '--allow-empty', '-m', 'c1']);
    await exec.run(root, ['remote', 'add', 'hole', HOLE_URL]);
    return root;
  }

  it('取消：op 在 3 秒内按「已取消」落定，网络道随即空闲（修复前要等辅助子进程自己超时）', async () => {
    await openHole();
    try {
      const root = await mkRepo();
      const runner = new OpRunner(exec, undefined, () => 0);   // 关看门狗，只验证取消
      const p = runner.run(root, { kind: 'fetch', all: false, remote: 'hole' }, 1, () => undefined, done);
      expect(runner.laneBusy(root, 'net')).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 1500));   // 等 git 连上黑洞（期间没有任何输出）
      runner.cancel(1);
      const t0 = Date.now();
      const out = await Promise.race([p, new Promise<'TIMEOUT'>(resolve => setTimeout(() => resolve('TIMEOUT'), 5000))]);
      expect(out).toEqual({ ok: false, message: 'cancelled' });
      expect(Date.now() - t0).toBeLessThan(3000);
      expect(runner.laneBusy(root, 'net')).toBe(false);
    } finally {
      await closeHole();
    }
  }, 30_000);

  it('无输出看门狗：到点立即按停滞失败', async () => {
    await openHole();
    try {
      const root = await mkRepo();
      const runner = new OpRunner(exec, undefined, () => 1);    // 1 秒无输出即判停滞
      const t0 = Date.now();
      const out = await runner.run(root, { kind: 'fetch', all: false, remote: 'hole' }, 2, () => undefined, done);
      expect(out.ok).toBe(false);
      expect(out.stalled).toBe(true);
      expect(Date.now() - t0).toBeLessThan(8000);
      expect(runner.laneBusy(root, 'net')).toBe(false);
    } finally {
      await closeHole();
    }
  }, 30_000);
});
