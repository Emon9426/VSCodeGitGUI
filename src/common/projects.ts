/**
 * 工程列表重排纯函数（v0.38 拖拽排序）：webview 乐观重排与宿主 projects.reorder 共用，
 * 保证两端对同一 ids 列表产生一致顺序。
 * 防御语义：ids 中未知项忽略（webview 传来的顺序与宿主 globalState 并发不一致时不报错）；
 * 未出现在 ids 中的项按原相对顺序垫底（外部新加/并发改动不丢失）。
 */

/** 按新顺序的 id 列表重排：返回新数组，不修改入参；ids 无效或未覆盖时缺漏项原序垫底 */
export function applyProjectOrder<T extends { id: string }>(list: readonly T[], ids: readonly string[]): T[] {
  const byId = new Map(list.map(p => [p.id, p]));
  const out: T[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    const p = byId.get(id);
    if (!p || seen.has(id)) continue;   // 未知 id 忽略、重复 id 只取一次
    seen.add(id);
    out.push(p);
  }
  for (const p of list) {
    if (!seen.has(p.id)) out.push(p);   // 缺漏项原相对顺序垫底
  }
  return out;
}
