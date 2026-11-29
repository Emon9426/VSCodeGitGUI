/**
 * 分支选择器（Issue #24）：搜索 + 子序列模糊匹配高亮的模态列表。
 * - filter 模式：头部含三个范围项（全部/本地/当前分支），其余为 ref 精选（与侧栏单击过滤同语义，可再点取消）
 * - checkout 模式（#40 收紧）：只列「能够被检出」的分支——本地没有同名分支的远程分支
 *   （选中即内联输入本地名检出为本地跟踪分支）；本地分支与已有本地对应的远程分支不再出现
 *   （本地分支检出走侧栏）；底部恒有「新建分支」行（checkout -b，基于当前 HEAD），无匹配时成为唯一可选项
 * - pullFrom 模式（Issue #112 跨分支拉取；#116 收紧）：只列远端分支——当前分支的上游
 *   远端分支置顶第一行并默认选中（Enter 即拉，直达保持），其余按远端→前缀组排序；
 *   本地分支隐藏（来源统一为取远端最新）。无上游/预选匹配不上时无高亮，Enter 不执行
 *   （首行是任意远端分支，误按回车会合并别支，须显式选择）
 * - 搜索结果（#40）：checkout 模式按分组与排序规则渲染——远程分组 → 递归前缀组，
 *   组间按远程序、组内（同叶组）按匹配分降序；filter/pullFrom 模式仍按匹配分平铺
 * 键盘：↑↓ 移动高亮、Enter 确认、Esc 关闭；无查询按分组呈现。
 */
import type { BranchInfo, GraphScope } from '../../common/models';
import { S, type App } from '../state';
import { el } from '../util';
import { iconSvg, type IconName } from '../icons';
import { fuzzyMatch } from '../fuzzy';
import { buildPrefixTree, countNode, stripRemote, walkPrefixTree, type PrefixNode } from './branchGroup';
import { openModal, toast } from './overlays';

type Row =
  | { kind: 'scope'; mode: GraphScope; remote: boolean; label: string; active: boolean }
  | { kind: 'local'; b: BranchInfo; active: boolean }
  | { kind: 'remote'; b: BranchInfo; remote: string; hasLocal: boolean }
  | { kind: 'create' };   // 新建分支（checkout -b），仅 checkout 模式渲染

interface Entry {
  row: Row;
  /** 参与匹配的文本（远程行用全名，剥离前缀与全名都可命中） */
  text: string;
  score: number;
  positions: number[];
  /** 缩进层级（#22 A1；v0.23.2 递归多级）：0=区内顶层行 28px，每深一级 +16px；查询态平铺不设（12px） */
  depth?: number;
  /** 分组态显示名（v0.23.2 剥组前缀短名）；查询态不设、用 display 名 */
  disp?: string;
}

export function openBranchPicker(app: App, mode: 'filter' | 'checkout' | 'pullFrom', preselect?: string): void {
  const st = S.state;
  if (!st) return;
  // #33 B2：未完成合并（MERGE_HEAD/rebase 中）禁止检出——git 会拒绝
  // （you need to resolve your current index first），此处预拦截并说明原因
  if (mode === 'checkout' && S.work.state?.mergeActive) {
    toast('warn', S.t('blockedByMerge'));
    return;
  }
  const { box, body, close } = openModal(mode === 'checkout' ? S.t('checkoutPickerTitle') : mode === 'pullFrom' ? S.t('pullPickerTitle') : S.t('filterPickerTitle'));
  box.classList.add('gg-bp');
  if (mode === 'checkout') box.classList.add('co');   // #101：勾选框列脱离树形缩进（缩进移到图标 margin）

  const search = el('input', 'gg-input gg-bp-search') as HTMLInputElement;
  search.placeholder = S.t('searchBranchPh');
  const list = el('div', 'gg-bp-list');
  // 远程内联检出输入区（点选远程分支时出现）
  const inline = el('div', 'gg-bp-inline hidden');
  const inlineLabel = el('span', 'gg-bp-inline-label', S.t('checkoutNameLabel'));
  const inlineInput = el('input', 'gg-input') as HTMLInputElement;
  const inlineGo = el('button', 'gg-btn primary', S.t('checkoutAsGo')) as HTMLButtonElement;
  inline.append(inlineLabel, inlineInput, inlineGo);
  // Issue #112：pullFrom 模式 hint 带当前分支名与策略（Sourcetree 式 From 语义一目了然）
  const strategyName = S.config.defaultPullStrategy === 'rebase' ? S.t('pullStrategyRebase')
    : S.config.defaultPullStrategy === 'ff-only' ? S.t('pullStrategyFfOnly') : S.t('pullStrategyMerge');
  const hint = el('div', 'gg-bp-hint', mode === 'checkout' ? S.t('pickerCheckoutHint')
    : mode === 'pullFrom' ? S.t('pullPickerHint', { branch: st.head.branch ?? '', strategy: strategyName })
      : S.t('pickerFilterHint'));
  // #88 批量检出动作条：勾选 ≥1 个远程分支时出现（清空在左 / 「检出 N 个」主按钮在右）
  const batchBar = el('div', 'gg-bp-batch hidden');
  const batchClear = el('button', 'gg-btn tiny', S.t('batchClear')) as HTMLButtonElement;
  const batchGo = el('button', 'gg-btn primary') as HTMLButtonElement;
  batchBar.append(batchClear, batchGo);
  body.append(search, list, inline, batchBar, hint);
  box.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });

  const localNames = new Set(st.branches.map(b => b.name));

  /** 全量条目（显示名/匹配名分离：远程行显示剥前缀名，匹配用全名）。
   *  #40：checkout 模式只收「可检出」条目——本地分支不进列表，远程分支剔除已有本地同名者 */
  const all: { row: Row; display: string; sub: string }[] = [];
  if (mode === 'filter') {
    // 范围 × 远程 4 组合（SourceTree 样式）：与工具栏下拉+Checkbox 一一对应，一次设齐
    const scope: GraphScope = st.scopeMode ?? S.config.graphBranchScope;
    const remoteCur = st.includeRemote ?? S.config.graphShowRemote;
    const combos: { mode: GraphScope; remote: boolean; label: string }[] = [
      { mode: 'all', remote: true, label: S.t('scopeAllWithRemote') },
      { mode: 'all', remote: false, label: S.t('scopeAllLocalOnly') },
      { mode: 'current', remote: true, label: S.t('scopeCurrentWithRemote') },
      { mode: 'current', remote: false, label: S.t('scopeCurrentLocalOnly') },
    ];
    for (const c of combos) {
      all.push({ row: { kind: 'scope', mode: c.mode, remote: c.remote, label: c.label, active: !st.filterRef && scope === c.mode && remoteCur === c.remote }, display: c.label, sub: '' });
    }
  }
  // Issue #116：pullFrom 只收远端分支（本地分支隐藏——来源统一为取远端最新）；
  // filter 模式本地行带过滤态 ✓
  if (mode === 'filter') {
    for (const b of st.branches) all.push({ row: { kind: 'local', b, active: st.filterRef === b.fullName }, display: b.name, sub: '' });
  }
  for (const g of st.remotes) {
    for (const b of g.branches) {
      const stripped = stripRemote(b.name);
      if (mode === 'checkout' && localNames.has(stripped)) continue;
      all.push({ row: { kind: 'remote', b, remote: g.name, hasLocal: localNames.has(stripped) }, display: stripped, sub: g.name });
    }
  }

  let entries: Entry[] = [];        // 当前渲染条目（与 DOM 行序一致）
  let active = 0;
  /** #88 批量检出勾选集（远程分支全名；render() 重建行后按此恢复勾选态） */
  const batchSel = new Set<string>();
  /** 内联输入态（Issue #24 三轮）：track=远程分支起本地名；create=新建分支（基于 HEAD） */
  let inlineMode: { kind: 'track'; src: { row: Row; display: string } } | { kind: 'create' } | null = null;

  /** 分区头（#22 A1；v0.23.2 递归；#87 图标化；#98 checkout 加勾选空槽保持选择列对齐）：
   *  level 1=大区（12px，可带类型图标 branch/syncFetch），
   *  ≥2=前缀组头（52px 起每深一级 +20px，folder 图标占位——与子行图标列严格对齐，侧栏同网格） */
  function sectionHead(text: string, count?: number, level: number = 1, icon?: IconName): HTMLElement {
    const h = el('div', `gg-bp-head${level > 1 ? ' l2' : ''}`);
    if (level > 1) h.style.setProperty('--k', String(level - 2));
    if (mode === 'checkout') h.appendChild(el('span', 'gg-bp-cbslot'));
    if (icon) {
      const ic = el('span', 'gg-bp-hic');
      ic.appendChild(iconSvg(icon));
      h.appendChild(ic);
    }
    h.appendChild(el('span', 'gg-bp-name', text));
    if (count !== undefined) h.appendChild(el('span', 'gg-bp-count', String(count)));
    return h;
  }

  /** 行节点：命中下标高亮 <b>；点击即确认。#87：●⑂⇅◎＋ 字形全换 SVG（与侧栏 #84 同体系） */
  function rowEl(e: Entry): HTMLElement {
    const r = e.row;
    const row = el('div', `gg-bp-row${e.depth !== undefined ? ' d' : ''}${r.kind === 'scope' ? ' scope' : ''}`);
    if (e.depth !== undefined) row.style.setProperty('--d', String(e.depth));
    const ic = el('span', 'gg-bp-ic');
    if (r.kind === 'scope') ic.appendChild(iconSvg('graph'));
    else if (r.kind === 'local') {
      ic.appendChild(iconSvg('branch'));
      if (r.b.isHead) ic.appendChild(el('span', 'gg-dot-badge'));
    } else ic.appendChild(iconSvg('branch'));
    row.appendChild(ic);
    const nm = el('span', 'gg-bp-name');
    const name = e.disp ?? displayNameOf(e);
    // #45：深层级被 ellipsis 截断时悬停看全名（远程含 remote 前缀全名）
    if (r.kind === 'remote') row.title = r.b.name;
    else if (r.kind === 'local') row.title = r.b.name;
    let last = 0;
    for (const p of e.positions) {
      if (p < last || p >= name.length) continue;
      if (p > last) nm.appendChild(document.createTextNode(name.slice(last, p)));
      nm.appendChild(el('b', undefined, name[p]));
      last = p + 1;
    }
    nm.appendChild(document.createTextNode(name.slice(last)));
    row.appendChild(nm);
    if (r.kind === 'local' && r.active) row.appendChild(el('span', 'gg-bp-flag', '✓'));
    if (r.kind === 'remote') {
      if (r.hasLocal) row.appendChild(el('span', 'gg-side-flag', S.t('branchHasLocal')));
      row.appendChild(el('span', 'gg-bp-sub', r.remote));
    }
    // #88/#98 批量勾选框（仅 checkout 模式）：行首固定选择列（checkbox 即 13px 槽，
    // 组头/新建行用空槽占位——全列对齐）；行点击仍是单个立即检出，互不干扰
    if (mode === 'checkout' && r.kind === 'remote') {
      const cb = el('input', 'gg-bp-cb') as HTMLInputElement;
      cb.type = 'checkbox';
      cb.checked = batchSel.has(r.b.name);
      cb.addEventListener('click', e => e.stopPropagation());
      cb.addEventListener('change', () => {
        if (cb.checked) batchSel.add(r.b.name); else batchSel.delete(r.b.name);
        updateBatchBar();
      });
      row.prepend(cb);
    }
    row.addEventListener('click', () => { active = entries.indexOf(e); paintActive(); pick(e); });
    return row;
  }

  /** 高亮下标基于 display 名，而 e.text（远程=全名）用于匹配——把 positions 映射回 display 名 */
  function displayNameOf(e: Entry): string {
    const src = all.find(a => a.row === e.row);
    return src ? src.display : '';
  }

  function render(): void {
    list.textContent = '';
    const q = search.value.trim();
    const ordered: Entry[] = [];
    const addRow = (a: { row: Row; display: string; sub: string }, positions: number[] = [], depth?: number, disp?: string) => {
      const e: Entry = { row: a.row, text: '', score: 0, positions, depth, disp };
      ordered.push(e);
      list.appendChild(rowEl(e));
    };
    /** 前缀组树递归（v0.23.2；#46 收敛为 walkPrefixTree）：以 depth=0 调用 → 一级组头 level 2（26px）、组内行 depth 1（44px），每深一级 +16px */
    const renderTree = (node: PrefixNode<{ row: Row; display: string; sub: string }>, depth: number): void => {
      walkPrefixTree(node, a => a.display, {
        item: (a, d, disp) => addRow(a, [], d, disp),
        group: (ch, d) => {
          list.appendChild(sectionHead(`${ch.seg}/`, countNode(ch), d + 1, 'folder'));
          renderTree(ch, d);
        },
      }, depth);
    };
    /** 子序列模糊命中收集（远程行用全名匹配） */
    const collectHits = () => {
      const hits: { a: { row: Row; display: string; sub: string }; score: number; positions: number[]; text: string }[] = [];
      for (const a of all) {
        const matchText = a.row.kind === 'remote' ? a.row.b.name : a.display;
        const hit = fuzzyMatch(q, matchText);
        if (hit) hits.push({ a, score: hit.score, positions: hit.positions, text: matchText });
      }
      return hits;
    };

    if (q) {
      const hits = collectHits().sort((x, y) => y.score - x.score);
      if (mode === 'checkout') {
        // #40：checkout 搜索结果套用分组与排序规则——一级按远程（st.remotes 顺序），
        // 二级起递归前缀组（字母序），同叶组内保持匹配分降序
        const byRemote = new Map<string, typeof hits>();
        for (const h of hits) {
          const arr = byRemote.get((h.a.row as { remote: string }).remote) ?? [];
          arr.push(h);
          byRemote.set((h.a.row as { remote: string }).remote, arr);
        }
        // 远程行 positions 基于全名，display 是剥前缀名——偏移映射（全名 = remote + '/' + display）
        const posOf = new Map<Row, number[]>();
        for (const h of hits) {
          const off = h.a.row.kind === 'remote' ? h.a.row.b.name.length - h.a.display.length : 0;
          posOf.set(h.a.row, off ? h.positions.map(p => p - off).filter(p => p >= 0) : [...h.positions]);
        }
        const renderHitTree = (node: PrefixNode<{ row: Row; display: string; sub: string }>, depth: number): void => {
          walkPrefixTree(node, a => a.display, {
            item: (a, d, disp) => {
              // #45：display 名再被剥掉组前缀——命中位置须补扣该前缀长度（含分隔斜杠），
              // 否则命中组前缀字符时高亮错位、命中内层时越界丢失
              const cut = a.display.length - disp.length;
              const base = posOf.get(a.row) ?? [];
              addRow(a, cut ? base.map(p => p - cut).filter(p => p >= 0) : base, d, disp);
            },
            group: (ch, d) => {
              list.appendChild(sectionHead(`${ch.seg}/`, countNode(ch), d + 1, 'folder'));
              renderHitTree(ch, d);
            },
          }, depth);
        };
        let any = false;
        for (const g of st?.remotes ?? []) {
          const groupHits = byRemote.get(g.name);
          if (!groupHits?.length) continue;
          any = true;
          list.appendChild(sectionHead(`${S.t('pickerRemotes')} · ${g.name}`, groupHits.length, 1, 'syncFetch'));
          const rg = buildPrefixTree(groupHits.map(h => h.a), a => a.display);
          for (const a of rg.top) addRow(a, posOf.get(a.row) ?? [], 0);
          renderHitTree(rg.root, 0);
        }
        if (!any) list.appendChild(el('div', 'gg-bp-empty', S.t('pickerNoMatch')));
      } else if (hits.length) {
        for (const h of hits) {
          const off = h.a.row.kind === 'remote' ? h.a.row.b.name.length - h.a.display.length : 0;
          const positions = off ? h.positions.map(p => p - off).filter(p => p >= 0) : h.positions;
          addRow(h.a, positions);
        }
      } else {
        list.appendChild(el('div', 'gg-bp-empty', S.t('pickerNoMatch')));
      }
    } else {
      // 无查询：分组呈现（范围项 → 当前 → 本地（前缀分组）→ 各远程（剥前缀再分组））；
      // #40：checkout 模式本地分支不进列表，只剩远程组，空态给出指引
      if (mode === 'filter') {
        const scopes = all.filter(a => a.row.kind === 'scope');
        if (scopes.length) {
          list.appendChild(sectionHead(S.t('pickerScope')));
          for (const a of scopes) addRow(a, [], 0);
        }
      }
      const locals = all.filter(a => a.row.kind === 'local');
      const remotes = all.filter(a => a.row.kind === 'remote');
      if (locals.length) {
        const headName = st?.head.branch;
        const headEntry = locals.find(a => (a.row as { b: BranchInfo }).b.name === headName);
        if (headEntry) {
          list.appendChild(sectionHead(S.t('pickerCurrent')));
          addRow(headEntry, [], 0);
        }
        const others = locals.filter(a => (a.row as { b: BranchInfo }).b.name !== headName);
        list.appendChild(sectionHead(S.t('pickerLocals'), others.length, 1, 'branch'));
        const lg = buildPrefixTree(others, a => a.display);
        for (const a of lg.top) addRow(a, [], 0);
        renderTree(lg.root, 0);
      }
      if (remotes.length) {
        // Issue #116：pullFrom 当前分支的上游远端分支置顶第一行（默认选中、Enter 即拉），
        // 其余仍按远端→前缀组排序（上游行不重复出现）
        let upstreamEntry: { row: Row; display: string; sub: string } | undefined;
        if (mode === 'pullFrom') {
          const upstream = st?.branches.find(b => b.isHead)?.upstream;
          upstreamEntry = upstream
            ? remotes.find(a => a.row.kind === 'remote' && a.row.b.name === upstream)
            : undefined;
          if (upstreamEntry) {
            list.appendChild(sectionHead(S.t('pickerUpstream')));
            addRow(upstreamEntry, [], 0);
          }
        }
        const byOrigin = new Map<string, { row: Row; display: string; sub: string }[]>();
        for (const a of remotes) {
          const arr = byOrigin.get((a.row as { remote: string }).remote) ?? [];
          arr.push(a);
          byOrigin.set((a.row as { remote: string }).remote, arr);
        }
        for (const [origin, arr] of byOrigin) {
          const rest = upstreamEntry ? arr.filter(a => a !== upstreamEntry) : arr;
          list.appendChild(sectionHead(`${S.t('pickerRemotes')} · ${origin}`, rest.length, 1, 'syncFetch'));
          const rg = buildPrefixTree(rest, a => a.display);
          for (const a of rg.top) addRow(a, [], 0);
          renderTree(rg.root, 0);
        }
      } else if (mode === 'checkout' && (st?.remotes.length ?? 0) > 0) {
        // 全部远程分支都已有本地对应：列表只剩「新建分支」，说明去向
        list.appendChild(el('div', 'gg-bp-empty', S.t('pickerAllTracked')));
      }
    }
    // 检出模式：底部恒有「新建分支」行（无匹配时成为唯一可选项，Enter 直达新建；搜索词即预填名）
    if (mode === 'checkout') {
      const e: Entry = { row: { kind: 'create' }, text: '', score: 0, positions: [], depth: 0 };
      ordered.push(e);
      list.appendChild(createRowEl(e, q));
    }
    entries = ordered;
    if (active >= entries.length) active = Math.max(0, entries.length - 1);
    paintActive();
    updateBatchBar();   // #88：行重建后恢复勾选态驱动的批量条
  }

  /** #88 批量条刷新：勾选数驱动显隐与按钮文案 */
  function updateBatchBar(): void {
    const n = batchSel.size;
    batchBar.classList.toggle('hidden', n === 0);
    batchGo.textContent = S.t('batchCheckoutGo', { n: String(n) });
    batchGo.title = S.t('batchCheckoutTip');
  }

  batchClear.addEventListener('click', () => { batchSel.clear(); render(); });
  batchGo.addEventListener('click', () => {
    if (!batchSel.size) return;
    // 勾选的远程分支全名 → 逐个同名跟踪检出（串行 + 阻塞进度由 #88 队列驱动）
    const items = [...batchSel].map(remote => ({ name: stripRemote(remote), remote }));
    app.checkoutMany(items);
    close();
  });

  /** 「＋ 新建分支 “<q>”」特殊行：基于当前 HEAD 的 checkout -b（#98 行首留勾选空槽保持选择列） */
  function createRowEl(e: Entry, q: string): HTMLElement {
    const row = el('div', 'gg-bp-row create');
    row.appendChild(el('span', 'gg-bp-cbslot'));
    const ic = el('span', 'gg-bp-ic');
    ic.appendChild(iconSvg('plus'));
    row.appendChild(ic);
    const nm = el('span', 'gg-bp-name');
    nm.appendChild(document.createTextNode(S.t('pickerCreateBranch') + (q ? ' ' : '')));
    if (q) nm.appendChild(el('b', undefined, q));
    row.appendChild(nm);
    row.appendChild(el('span', 'gg-bp-sub', 'HEAD'));
    row.title = S.t('pickerCreateHint');
    row.addEventListener('click', () => { active = entries.indexOf(e); paintActive(); pick(e); });
    return row;
  }

  function paintActive(): void {
    const rows = [...list.querySelectorAll('.gg-bp-row')] as HTMLElement[];
    rows.forEach((r, i) => r.classList.toggle('active', i === active));
    rows[active]?.scrollIntoView({ block: 'nearest' });
  }

  /** 确认条目：scope → setScopeRemote（范围+远程一次设齐）；local → 过滤/检出；remote → 过滤 / 内联输入本地名；create → 内联输入新名 */
  function pick(e: Entry): void {
    const r = e.row;
    if (r.kind === 'create') {
      // 新建分支（checkout -b @ HEAD）：搜索词预填——搜索即命名
      inlineMode = { kind: 'create' };
      inlineLabel.textContent = S.t('pickerCreateBranch');
      inlineGo.textContent = S.t('createBranchGo');
      hint.textContent = S.t('pickerCreateHint');
      inline.classList.remove('hidden');
      inlineInput.value = search.value.trim();
      inlineInput.focus();
      inlineInput.select();
      return;
    }
    const src = all.find(a => a.row === r);
    if (!src) return;
    if (r.kind === 'scope') {
      app.setScopeRemote(r.mode, r.remote);
      close();
    } else if (mode === 'pullFrom') {
      // Issue #116：只列远端行——取远端最新合并（git pull <remote> <短名>）；
      // 本地源（git pull . <name>）随本地行隐藏而移除 UI 入口（runner 能力保留）
      if (r.kind === 'remote') app.pullFrom(r.remote, src.display);
      close();
    } else if (r.kind === 'local') {
      if (mode === 'checkout') app.checkoutRef(r.b.name);
      else app.setFilter(S.state?.filterRef === r.b.fullName ? null : r.b.fullName);
      close();
    } else if (mode === 'checkout') {
      // 远程分支：底部内联输入本地名（一步直达，不叠弹窗）
      inlineMode = { kind: 'track', src };
      inlineLabel.textContent = S.t('checkoutNameLabel');
      inlineGo.textContent = S.t('checkoutAsGo');
      hint.textContent = S.t('pickerCheckoutHint');
      inline.classList.remove('hidden');
      inlineInput.value = src.display;
      inlineInput.focus();
      inlineInput.select();
    } else {
      app.setFilter(S.state?.filterRef === r.b.fullName ? null : r.b.fullName);
      close();
    }
  }

  function resetInline(): void {
    inlineMode = null;
    inline.classList.add('hidden');
    hint.textContent = mode === 'checkout' ? S.t('pickerCheckoutHint') : S.t('pickerFilterHint');
  }

  search.addEventListener('input', () => { active = 0; resetInline(); render(); });
  search.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = entries.length;
      if (!n) return;
      // Issue #116：pullFrom 无预选初始态 active=-1（无高亮）——任一方向起步都落到首行
      if (active < 0) active = 0;
      else active = e.key === 'ArrowDown' ? (active + 1) % n : (active - 1 + n) % n;
      paintActive();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (entries[active]) pick(entries[active]);
    } else if (e.key === ' ' && mode === 'checkout') {
      // #88：空格勾选/取消当前高亮的远程行（与行内复选框同一集合）
      const cur = entries[active];
      if (cur?.row.kind === 'remote') {
        e.preventDefault();
        const nm = cur.row.b.name;
        if (batchSel.has(nm)) batchSel.delete(nm); else batchSel.add(nm);
        render();
      }
    }
  });
  inlineInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      goInline();
    } else if (e.key === 'Escape') {
      // #49：只回到搜索态，阻止冒泡到 box 级 Esc（否则整个选择器被关掉）
      e.stopPropagation();
      resetInline();
      search.focus();
    }
  });
  inlineGo.addEventListener('click', goInline);

  function goInline(): void {
    const name = inlineInput.value.trim();
    if (!name) return;
    if (inlineMode?.kind === 'track' && inlineMode.src.row.kind === 'remote') {
      app.checkoutTrack(name, inlineMode.src.row.b.name);
      close();
    } else if (inlineMode?.kind === 'create') {
      app.checkoutCreate(name);
      close();
    }
  }

  render();
  // Issue #116：pullFrom 初始预选——上游/preselect 精确匹配远端行；匹配不上 active=-1
  // （无高亮、Enter 不执行——首行是任意远端分支，误按回车会合并别支，须显式选择）
  if (mode === 'pullFrom') {
    active = -1;
    if (preselect) {
      const idx = entries.findIndex(e => e.row.kind === 'remote' && e.row.b.name === preselect);
      if (idx >= 0) active = idx;
    }
    paintActive();
  }
  search.focus();
}
