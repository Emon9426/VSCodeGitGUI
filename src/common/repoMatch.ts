/**
 * 文件路径与仓库根匹配、角标汇总（T2/T5）。
 * 纯函数：Windows 分隔符/盘符大小写归一，嵌套仓库取最长前缀。
 */

function normalize(p: string): string {
  const norm = p.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:\//.test(norm) ? norm.toLowerCase() : norm;
}

/** 返回包含该文件的仓库根（原始字符串）；不在任何仓库内返回 undefined。 */
export function repoRootForPath(filePath: string, roots: readonly string[]): string | undefined {
  const file = normalize(filePath);
  if (!file) return undefined;
  let best: string | undefined;
  let bestLen = -1;
  for (const root of roots) {
    const r = normalize(root);
    if (!r) continue;
    if (file !== r && !file.startsWith(r + '/')) continue;
    if (r.length > bestLen) {
      best = root;
      bestLen = r.length;
    }
  }
  return best;
}

/** 活动栏角标：工作区全部仓库未提交改动文件总数（缺省按 0）。 */
export function sumDirty(entries: readonly { dirty?: number }[]): number {
  return entries.reduce((sum, e) => sum + (e.dirty ?? 0), 0);
}
