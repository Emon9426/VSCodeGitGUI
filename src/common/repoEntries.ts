/** 侧栏仓库条目的纯模型（无 vscode 依赖，便于单测）。 */
import { sumDirty } from './repoMatch';
import type { RepoMeta } from './models';

export interface RepoEntryView {
  meta: RepoMeta;
  branch?: string;
  detached?: boolean;
  dirty?: number;
}

export interface RepoStateInfo {
  repoId: string;
  dirtyCount: number;
  branch?: string;
  detached?: boolean;
}

export class RepoEntriesModel {
  entries: RepoEntryView[] = [];

  /** 阶段一：发现完成即按顺序出列表；同根仓库保留已有分支/脏数，避免整树刷新时角标清零闪烁（C5/CR-03）。 */
  reset(metas: RepoMeta[]): void {
    const prevByRoot = new Map(this.entries.map(e => [e.meta.root, e]));
    this.entries = metas.map(meta => {
      const prev = prevByRoot.get(meta.root);
      return prev ? { meta, branch: prev.branch, detached: prev.detached, dirty: prev.dirty } : { meta };
    });
  }

  /** 阶段二：单仓状态补齐；返回是否命中该仓库。 */
  applyStatus(root: string, info: { branch?: string; detached: boolean; dirtyCount: number }): boolean {
    const entry = this.entries.find(e => e.meta.root === root);
    if (!entry) return false;
    entry.branch = info.branch;
    entry.detached = info.detached;
    entry.dirty = info.dirtyCount;
    return true;
  }

  /** 仓库级事件（T4）：按 repoId 增量更新；字段缺省表示该维度未知，保留原值。 */
  updateRepo(evt: RepoStateInfo): boolean {
    const entry = this.entries.find(e => e.meta.id === evt.repoId);
    if (!entry) return false;
    if (evt.detached !== undefined) {
      entry.detached = evt.detached;
      entry.branch = evt.detached ? undefined : evt.branch;
    }
    if (evt.branch !== undefined) entry.branch = evt.branch;
    entry.dirty = evt.dirtyCount;
    return true;
  }

  /** 活动栏角标：工作区全部仓库未提交改动文件总数。 */
  totalDirty(): number {
    return sumDirty(this.entries);
  }
}
