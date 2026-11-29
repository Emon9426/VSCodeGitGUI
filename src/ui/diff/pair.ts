/**
 * 差异行配对（纯逻辑，渲染层消费）：unified diff 中紧邻的 del 块 + add 块
 * 语义上是同一处「修改」——配对后以 M（浅黄）呈现，并算出旧/新行内被更新
 * 字符的区间；纯新增块 A、纯删除块 D。数据层 DiffLine（git 口径）不变。
 */
import type { DiffLine } from '../../common/models';

export type DiffRowKind = 'ctx' | 'add' | 'del' | 'mod-old' | 'mod-new';

export interface DiffRow {
  line: DiffLine;
  kind: DiffRowKind;
  /** 行内被更新部分 [start, end)（基于 line.text）；仅 mod 行且确有变化时存在 */
  chStart?: number;
  chEnd?: number;
}

/** 公共前后缀夹逼：a 相对 b 的变化区间 [start, end)（start >= end 表示无差异段） */
function changedRange(a: string, b: string): [number, number] {
  const min = Math.min(a.length, b.length);
  let p = 0;
  while (p < min && a.charCodeAt(p) === b.charCodeAt(p)) p++;
  let s = 0;
  while (s < min - p && a.charCodeAt(a.length - 1 - s) === b.charCodeAt(b.length - 1 - s)) s++;
  return [p, a.length - s];
}

function modRow(line: DiffLine, kind: 'mod-old' | 'mod-new', other: string): DiffRow {
  const [start, end] = changedRange(line.text, other);
  return start >= end ? { line, kind } : { line, kind, chStart: start, chEnd: end };
}

/** 一个 hunk 的行序列 → 带 A/M/D 语义的行序列（保持原相对顺序：旧行在前、新行在后） */
export function pairHunkLines(lines: DiffLine[]): DiffRow[] {
  const out: DiffRow[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind !== 'del') {
      out.push({ line: lines[i], kind: lines[i].kind });
      i++;
      continue;
    }
    const dels: DiffLine[] = [];
    while (i < lines.length && lines[i].kind === 'del') dels.push(lines[i++]);
    // 紧随其后（无 ctx 隔断）的 add 块才构成「修改」；被 ctx 分开的按纯增/纯删呈现
    const adds: DiffLine[] = [];
    while (i < lines.length && lines[i].kind === 'add') adds.push(lines[i++]);
    const pairs = Math.min(dels.length, adds.length);
    for (let k = 0; k < pairs; k++) out.push(modRow(dels[k], 'mod-old', adds[k].text));
    for (let k = 0; k < pairs; k++) out.push(modRow(adds[k], 'mod-new', dels[k].text));
    for (let k = pairs; k < dels.length; k++) out.push({ line: dels[k], kind: 'del' });
    for (let k = pairs; k < adds.length; k++) out.push({ line: adds[k], kind: 'add' });
  }
  return out;
}
