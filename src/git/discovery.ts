/**
 * 工作区仓库发现（设计方案 6.3）。
 */
import * as crypto from 'crypto';
import * as path from 'path';
import type { RepoMeta } from '../common/models';
import { GitExecutor } from './executor';

export function repoIdOf(root: string): string {
  const norm = root.replace(/[\\/]+$/, '');
  // 仅为路径生成稳定短 ID（globalState 持久化键），非加密用途；sha-256 取前 8 位十六进制
  return crypto.createHash('sha256').update(norm).digest('hex').slice(0, 8);
}

export async function discoverRepos(executor: GitExecutor, workspaceFolders: readonly { uri: { fsPath: string } }[]): Promise<RepoMeta[]> {
  const repos = new Map<string, RepoMeta>();
  // 各文件夹并行探测（多根工作区不再串行等待；单个 spawn 慢时整体仍尽快返回）
  const found = await Promise.all(workspaceFolders.map(async folder => {
    try {
      const r = await executor.run(folder.uri.fsPath, ['rev-parse', '--show-toplevel']);
      // git 返回正斜杠路径（D:/x/y）；统一规范为系统原生分隔符，
      // 否则后续 path.resolve 前缀比对（安全检查）会误判越界
      const root = path.resolve(r.stdout.trim());
      if (r.exitCode === 0 && root) {
        const id = repoIdOf(root);
        return { id, meta: { id, name: path.basename(root), root } as RepoMeta };
      }
    } catch { /* 该文件夹不是 git 仓库 */ }
    return undefined;
  }));
  for (const item of found) {
    if (item && !repos.has(item.id)) repos.set(item.id, item.meta);
  }
  return [...repos.values()];
}

/**
 * 共享 git 探测（v0.14.7）：活动栏树与主面板启动期共用一次 detect。
 * in-flight 去重（并发调用拿到同一 promise）+ 成功结果缓存（键=配置的 gitPath，
 * 配置变化自然失效重探）；失败不缓存，下次调用重试。
 */
let detectInflight: { key: string; p: Promise<GitExecutor> } | undefined;
let detectCached: { key: string; executor: GitExecutor } | undefined;

/**
 * 共享仓库发现（T3/C4）：侧栏树与主面板共用一次 discover——in-flight 去重 + 短期缓存（TTL），
 * 失败不缓存。键 = 配置的 gitPath + 工作区根列表；超时后自动重探，显式失效由调用方触发。
 */
export const DISCOVER_TTL_MS = 30_000;

export interface SharedDiscoverOptions {
  ttlMs?: number;
  now?: number;
}

interface DiscoverCacheEntry {
  metas: RepoMeta[];
  at: number;
}

const discoverInflight = new Map<string, Promise<RepoMeta[]>>();
const discoverCached = new Map<string, DiscoverCacheEntry>();

function discoverKey(configured: string, workspaceFolders: readonly { uri: { fsPath: string } }[]): string {
  return [configured, ...workspaceFolders.map(f => f.uri.fsPath)].join('\u0000');
}

export function sharedDiscoverRepos(
  executor: GitExecutor,
  workspaceFolders: readonly { uri: { fsPath: string } }[],
  configured = '',
  opts: SharedDiscoverOptions = {},
): Promise<RepoMeta[]> {
  const now = opts.now ?? Date.now();
  const ttlMs = opts.ttlMs ?? DISCOVER_TTL_MS;
  const key = discoverKey(configured, workspaceFolders);
  const cached = discoverCached.get(key);
  if (cached) {
    if (now - cached.at <= ttlMs) return Promise.resolve(cached.metas);
    discoverCached.delete(key);   // 过期：重新探测（会话内新建/删除仓库可被发现）
  }
  const inflight = discoverInflight.get(key);
  if (inflight) return inflight;
  const p = discoverRepos(executor, workspaceFolders).then(
    metas => {
      discoverCached.set(key, { metas, at: opts.now ?? Date.now() });
      discoverInflight.delete(key);
      return metas;
    },
    err => {
      discoverInflight.delete(key);   // 失败不缓存：下次重试
      throw err;
    },
  );
  discoverInflight.set(key, p);
  return p;
}

/** 工作区根列表或 gitPath 变化 / 手动刷新 / 焦点兜底：丢弃共享发现缓存（下次调用重新发现）。 */
export function invalidateSharedDiscover(): void {
  discoverCached.clear();
  discoverInflight.clear();
}

export function sharedDetect(configured: string, builtin: string | undefined): Promise<GitExecutor> {
  const key = configured || '';
  if (detectCached && detectCached.key === key) return Promise.resolve(detectCached.executor);
  if (detectInflight && detectInflight.key === key) return detectInflight.p;
  const p = GitExecutor.detect(configured, builtin).then(
    executor => {
      detectCached = { key, executor };
      detectInflight = undefined;
      return executor;
    },
    err => {
      detectInflight = undefined;   // 失败不缓存：下次重试
      throw err;
    },
  );
  detectInflight = { key, p };
  return p;
}
