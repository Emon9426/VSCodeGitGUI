/** 内联 unified diff 渲染（设计方案 7.2）。紧凑模式只显示增删行，无差异段落折叠为 ⋯。
 *  v0.7.2：行数超阈值时分块挂载（首块 500 行 + “展开剩余”），避免一次挂载数千节点。 */
import type { DiffPayload, DiffLine } from '../../common/models';
import type { DiffRow } from './pair';
import { pairHunkLines } from './pair';
import { S } from '../state';
import { el, clearChildren } from '../util';

/** 单次挂载的最大行数（超出部分由按钮按块展开） */
const CHUNK = 500;

export function renderDiff(
  container: HTMLElement,
  payload: DiffPayload | undefined,
  path: string | undefined,
  compact: boolean,
  onOpenBuiltin: () => void,
): void {
  clearChildren(container);
  if (!payload || !path) return;

  if (payload.kind === 'binary') {
    container.appendChild(el('div', 'gg-diff-note', S.t('binaryFile')));
    return;
  }
  if (payload.kind === 'tooLarge') {
    container.appendChild(el('div', 'gg-diff-note', S.t('tooLargeDiff')));
    const btn = el('button', 'gg-btn small', S.t('openInDiffEditor'));
    btn.addEventListener('click', onOpenBuiltin);
    container.appendChild(btn);
    return;
  }
  if (payload.kind === 'empty') {
    container.appendChild(el('div', 'gg-diff-note', '—'));
    return;
  }

  // 先按行规格构建全部节点（不挂载），再分块挂载。
  // 行统一挂在 .gg-diff-inner 内层（inline-block + min-width:100%）：
  // 内层宽 = max(可视宽, 最长行)，行背景得以铺满整个横向滚动区，而非仅可视宽
  const inner = el('div', 'gg-diff-inner');
  const rows: HTMLElement[] = [];
  for (const hunk of payload.diff.hunks) {
    rows.push(el('div', 'gg-dl hunk', hunk.header));

    // 配对后的行序列：紧邻 del+add 块 → 修改 M（浅黄）；纯增 A / 纯删 D
    const paired = pairHunkLines(hunk.lines);
    if (!compact) {
      for (const row of paired) rows.push(lineRow(row));
      continue;
    }
    // 紧凑模式：跳过上下文行，在断层处插入 ⋯ 行（标注下一处差异的行号）
    let gapPending = false;
    let shown = 0;
    for (const row of paired) {
      if (row.kind === 'ctx') {
        gapPending = true;
        continue;
      }
      if (gapPending && shown > 0) {
        rows.push(gapRow(row.line));
      }
      gapPending = false;
      rows.push(lineRow(row));
      shown++;
    }
  }

  let shownCount = 0;
  const moreBtn = rows.length > CHUNK ? el('button', 'gg-btn small gg-diff-more') : undefined;
  const appendChunk = (): void => {
    const next = Math.min(rows.length, shownCount + CHUNK);
    const frag = document.createDocumentFragment();
    for (; shownCount < next; shownCount++) frag.appendChild(rows[shownCount]);
    inner.insertBefore(frag, null);
    if (moreBtn) {
      if (shownCount >= rows.length) moreBtn.remove();
      else moreBtn.textContent = S.t('showMoreLines', { n: rows.length - shownCount });
    }
  };
  if (moreBtn) {
    moreBtn.addEventListener('click', appendChunk);
    moreBtn.textContent = S.t('showMoreLines', { n: rows.length - Math.min(CHUNK, rows.length) });
  }
  container.appendChild(inner);
  if (moreBtn) container.appendChild(moreBtn);
  appendChunk();
}

function lineRow(row: DiffRow): HTMLElement {
  const isMod = row.kind === 'mod-old' || row.kind === 'mod-new';
  const cls = isMod ? 'mod' : row.kind;
  const line = el('div', `gg-dl ${cls}${isMod ? ` ${row.kind}` : ''}`);
  // 行号双列包一层 sticky：横向滚动长行时行号固定在左缘（背景不透明，遮挡滚过的文字）
  const nos = el('span', 'gg-lnos');
  const oldNo = el('span', 'gg-ln', row.line.oldNo !== undefined ? String(row.line.oldNo) : '');
  const newNo = el('span', 'gg-ln', row.line.newNo !== undefined ? String(row.line.newNo) : '');
  nos.append(oldNo, newNo);
  // 行号后标记 A/M/D（Add / Modify / Delete）
  const mark = isMod ? 'M' : row.kind === 'add' ? 'A' : row.kind === 'del' ? 'D' : ' ';
  const marker = el('span', 'gg-mark', mark);
  const text = el('span', 'gg-text');
  if (row.chStart !== undefined && row.chEnd !== undefined) {
    // 修改行：被更新的具体内容用更深一档的黄（.gg-ch）标出精确位置
    text.append(
      document.createTextNode(row.line.text.slice(0, row.chStart)),
      el('span', 'gg-ch', row.line.text.slice(row.chStart, row.chEnd)),
      document.createTextNode(row.line.text.slice(row.chEnd)),
    );
  } else {
    text.textContent = row.line.text || ' ';
  }
  line.append(nos, marker, text);
  return line;
}

function gapRow(next: DiffLine): HTMLElement {
  const oldNo = next.oldNo !== undefined ? String(next.oldNo) : '';
  const newNo = next.newNo !== undefined ? String(next.newNo) : '';
  const label = oldNo && newNo ? `${oldNo} → ${newNo}` : (oldNo || newNo);
  return el('div', 'gg-dl gap', `⋯ ${label} ⋯`);
}
