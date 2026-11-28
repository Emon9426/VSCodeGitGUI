/**
 * 远端推送状态（v0.39）：判定页内提交是否已被推送（被任一远程跟踪分支包含）。
 * 一次 rev-list 求出「本地独有」集合（通常仅数条，即 ahead 的提交），页内 O(1) 查表打标。
 */
import type { Commit } from '../common/models';
import type { GitExecutor } from './executor';

/** rev-list 参数：HEAD+本地分支可达、排除全部远程跟踪分支 → 未推送集合 */
const UNPUSHED_ARGS = ['rev-list', 'HEAD', '--branches', '--not', '--remotes'];

/**
 * 页内提交打远端推送标志（纯函数供单测）：sha 命中未推送集合 → pushed=false（本地独有），
 * 其余 → true（至少被一个远程跟踪分支包含）。
 */
export function applyPushFlags(commits: Commit[], unpushed: Set<string>): void {
  for (const c of commits) c.pushed = !unpushed.has(c.sha);
}

/**
 * 未推送提交集合：HEAD 与本地分支可达、且不被任何远程跟踪分支包含的提交。
 * 输出通常仅数条（ahead 的提交），远端与本地同源时为空。
 * 失败（如空仓库 rev-list HEAD 报错）返回 null——状态未知，调用方不打标志。
 */
export async function unpushedShasOf(git: GitExecutor, root: string): Promise<Set<string> | null> {
  // 方法引用别名：executor.exec 是 execFile+参数数组的安全通道（无 shell、无拼接）
  const run = git.exec.bind(git);
  try {
    const r = await run(root, UNPUSHED_ARGS);
    const set = new Set<string>();
    for (const line of r.stdout.split('\n')) {
      const s = line.trim();
      if (s) set.add(s);
    }
    return set;
  } catch {
    return null;
  }
}
