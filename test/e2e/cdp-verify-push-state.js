/**
 * v0.40 提交图未推送范围样式 + 详情双击去向 实机验证（gb39 fixture 升级，attach 模式）。
 * 前置:VS Code 以 --extensionDevelopmentPath=<项目根>（已 build）+ --remote-debugging-port=<port>
 *      + 独立 user-data-dir 打开（fixture 由脚本自建）。
 * 用法:项目根 node test/e2e/cdp-verify-push-state.js <port> | <port> --fixture
 *
 *  安全形态：所有子进程调用均为逐项字面量参数数组（execFile 形态、无 shell、无 env/argv
 *  动态值进参数——夹具路径为本机固定常量，与既有 cdp-verify 脚本硬编码 Code.exe 同惯例）。
 *
 *  fixture（%TEMP%/gb39-e2e/gb39a，脚本自建；同时准备独立 profile 并预设中文界面）：
 *    origin.git（bare）+ work 克隆；main 上 c1..c3 已推送（c1 带 base.txt / keep.txt）；
 *    R1 仅在远端分支 remote-only（无本地分支承载）；
 *    U1 本地未推送：新增 added.txt(A) + 修改 base.txt(M) + 删除 keep.txt(D)，另新增 gone-later.txt（文本 A）
 *    与 gone-bin.dat（二进制 A）并在提交后从工作区移除；U2 本地未推送（空提交）。
 *
 *  P0 fixture 自建（--fixture 模式）+ rev-list 硬校验（未推送集合恰 = {U1,U2}，R1/c1..c3 均不在）
 *  P1 打开 GitBoard + webview 帧连接 + 列表渲染（默认 local 范围=5 行：U2,U1,c3,c2,c1）
 *  P3 未推送范围样式（Issue #123）：U2/U1 行 .unpushed 底色；仅 U1（顶部连续未推送区末行）.push-boundary
 *     + 「↑ 以上未推送」+ 行底虚线；U2 与 c 行无逐行徽标；c 行无底色无边界
 *  P4 点 U2 行 → 详情「远端状态」= 未推送（push-pending）
 *  P5 点 c1 行 → 详情「远端状态」= 已推送（push-ok）
 *  P7 详情双击去向（Issue #124，点 U1 行后）：双击 added.txt(A) → 工作台打开普通文本编辑器（非差异）；
 *     双击 base.txt(M) → 差异编辑器；双击 keep.txt(D) → 差异编辑器；
 *     双击 gone-later.txt（文本 A、工作区已无）→ 该提交版本的只读快照；双击 gone-bin.dat（二进制 A、工作区已无）→ 差异编辑器
 *  P8 截图留档（.playwright-mcp/e2e-40-*.png）
 *  P9 真实 push 后点工具栏刷新（.gg-tb-btn）→ 底色与边界全部消失；已打开详情的远端状态同步为「已推送」
 *     （bare main=U2 硬校验）
 */
const { chromium } = require('playwright-core');
const WebSocket = require('ws');
const { spawnSync } = require('child_process');
const fs = require('fs');

const PORT = (() => {
  const raw = process.argv[2] || '9263';
  if (!/^\d+$/.test(raw)) throw new Error('port must be digits only');
  const p = parseInt(raw, 10);
  if (p < 2000 || p > 65535) throw new Error('port out of range');
  return raw;
})();

/** 本机固定夹具路径（勿由 env/argv 注入——保持子进程参数数组零外部输入） */
const GB = 'C:/Users/Emon/AppData/Local/Temp/gb39-e2e/gb39a';
const WORK = GB + '/work';
const BARE = GB + '/origin.git';
/** 测试专用 VS Code profile（独立 user-data-dir；预设中文界面便于截图核对中文文案） */
const USER = 'C:/Users/Emon/AppData/Local/Temp/gb39-e2e/vscode-user-40';

let seq = 0;
const evalRaw = (ws, expr) => new Promise((res) => {
  const id = ++seq;
  ws.once('message', raw => { const m = JSON.parse(raw); if (m.id === id) res(m.result?.result?.value); });
  ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true } }));
});
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const check = (name, cond, detail) => { results.push({ name, pass: !!cond }); console.log((cond ? 'PASS' : 'FAIL') + ' | ' + name + (detail ? ' | ' + detail : '')); };
const waitEval = async (E, js, timeout, step = 400) => {
  for (let t = 0; t < timeout; t += step) {
    if (await E(js).catch(() => false)) return true;
    await sleep(step);
  }
  return false;
};

/**
 * fixture 幂等重建：已推送 c1..c3 / 仅远端 R1 / 本地未推送 U1（A+M+D 三种文件变更）、U2；
 * 并准备独立 profile（关闭 Workspace Trust、无欢迎页、GitBoard 界面中文）。
 */
function buildFixture() {
  fs.rmSync(GB, { recursive: true, force: true });
  spawnSync('git', ['init', '--bare', '-b', 'main', '-q', BARE], { stdio: 'ignore' });
  spawnSync('git', ['clone', '-q', BARE, WORK], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'config', 'user.name', 'Emon'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'config', 'user.email', 'emon@example.com'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'config', 'commit.gpgsign', 'false'], { stdio: 'ignore' });
  // c1：两个文本文件（base.txt 后续被 U1 修改、keep.txt 被 U1 删除），供详情双击验证
  fs.writeFileSync(WORK + '/base.txt', 'line1\nline2\nline3\n');
  fs.writeFileSync(WORK + '/keep.txt', 'keep line\n');
  spawnSync('git', ['-C', WORK, 'add', '-A'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'commit', '-q', '-m', 'c1 base pushed'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'commit', '-q', '--allow-empty', '-m', 'c2 mid pushed'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'commit', '-q', '--allow-empty', '-m', 'c3 tip pushed'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'push', '-q', '-u', 'origin', 'main'], { stdio: 'ignore' });
  // R1：仅远端（推到远端分支 remote-only 后删本地承载分支）
  spawnSync('git', ['-C', WORK, 'checkout', '-q', '-b', 'tmp'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'commit', '-q', '--allow-empty', '-m', 'R1 remote only'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'push', '-q', 'origin', 'tmp:remote-only'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'checkout', '-q', 'main'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'branch', '-q', '-D', 'tmp'], { stdio: 'ignore' });
  // U1：新增 added.txt（A）+ 修改 base.txt（M）+ 删除 keep.txt（D）
  //     + 新增 gone-later.txt（文本 A）与 gone-bin.dat（二进制 A）——后两个在提交后从工作区移除，验证回退路径
  fs.writeFileSync(WORK + '/added.txt', 'added line1\nadded line2\n');
  fs.writeFileSync(WORK + '/gone-later.txt', 'snapshot line1\nsnapshot line2\n');
  fs.writeFileSync(WORK + '/gone-bin.dat', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x01, 0x02, 0x0a]));
  fs.writeFileSync(WORK + '/base.txt', 'line1\nline2 changed by U1\nline3\n');
  fs.rmSync(WORK + '/keep.txt');
  spawnSync('git', ['-C', WORK, 'add', '-A'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'commit', '-q', '-m', 'U1 local only'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'commit', '-q', '--allow-empty', '-m', 'U2 head local only'], { stdio: 'ignore' });
  // 「后来被删」：两个新增文件留在提交里、从工作区移除（不提交）——双击时 ui:openFile 报不存在，走回退
  fs.rmSync(WORK + '/gone-later.txt');
  fs.rmSync(WORK + '/gone-bin.dat');
  // 独立 profile：关闭信任提示 / 无欢迎页 / GitBoard 中文
  fs.mkdirSync(USER + '/User', { recursive: true });
  fs.writeFileSync(USER + '/User/settings.json', JSON.stringify({
    'security.workspace.trust.enabled': false,
    'workbench.startupEditor': 'none',
    'gitboard.language': 'zh-CN',
  }, null, 2));
}

(async () => {
  // --fixture：只建 fixture 即退（bash 先跑此模式再启动 VS Code，最后跑验证模式）
  if (process.argv.includes('--fixture')) {
    buildFixture();
    console.log('fixture ready: ' + WORK + ' | profile: ' + USER);
    process.exit(0);
  }
  if (!fs.existsSync(WORK)) { console.error('FATAL fixture 缺失:' + WORK + '（先跑 --fixture）'); process.exit(1); }

  // ---------------- P1：连接 + 开面板 + webview 帧 ----------------
  const b = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  const page = b.contexts()[0].pages().find(p => !p.url().includes('devtools')) || b.contexts()[0].pages()[0];
  await page.bringToFront();
  /** 点活动栏 GitBoard 图标（首次=打开面板；其后=把 GitBoard 页签切回前台） */
  const focusGitBoard = () => page.evaluate(() => {
    const ab = document.getElementById('workbench.parts.activitybar');
    const li = ab && [...ab.querySelectorAll('li.action-item')].find(el => {
      const a = el.querySelector('a');
      return /GitBoard/i.test(a?.getAttribute('aria-label') || a?.title || '');
    });
    if (li) { li.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); li.click(); return true; }
    return false;
  }).catch(() => false);
  let opened = false;
  for (let i = 0; i < 30 && !opened; i++) {
    opened = await focusGitBoard();
    if (!opened) await sleep(1000);
  }
  check('P1 打开 GitBoard 面板', opened);
  if (!opened) process.exit(1);

  /** 全新 profile 首启会连续弹引导弹窗（「登录以使用 GitHub Copilot」→「Make It Yours」选主题/键位），
   *  遮罩盖住界面、截图中 UI 虚化：逐个点掉。新版引导弹窗不是标准 monaco 对话框（无 .monaco-dialog-box），
   *  故全文档按按钮文字匹配；兜底点 [role=dialog] 内的关闭图标 */
  const dismissSignIn = () => page.evaluate(() => {
    const btn = [...document.querySelectorAll('button, [role="button"], .monaco-button')]
      .find(b => /continue without signing in|without signing in|get started|不登录|跳过|skip|开始使用/i.test(b.textContent || ''));
    if (btn) { btn.click(); return true; }
    const close = document.querySelector('[role="dialog"] .dialog-close-action, [role="dialog"] .codicon-close, .monaco-dialog-box .dialog-close-action');
    if (close) { close.click(); return true; }
    return false;
  }).catch(() => false);
  let dismissed = false;
  for (let i = 0; i < 12 && !dismissed; i++) { dismissed = await dismissSignIn(); if (!dismissed) await sleep(500); }
  for (let i = 0; i < 6; i++) { await sleep(600); if (!(await dismissSignIn())) break; }   // 多步弹窗：逐个关到没有为止
  console.log('INFO | 首启引导弹窗' + (dismissed ? '已关闭' : '未出现（无需处理）'));

  let E = null;
  for (let i = 0; i < 60 && !E; i++) {
    const ts = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    for (const t of ts.filter(t => t.type === 'iframe' && t.webSocketDebuggerUrl)) {
      const ws = new WebSocket(t.webSocketDebuggerUrl, { perMessageDeflate: false });
      await new Promise(r => { ws.once('open', r); ws.once('error', r); });
      if (ws.readyState !== 1) continue;
      const W = (js) => `(() => { const d = globalThis.document.querySelector('#active-frame')?.contentDocument; if (!d) return null; const document = d; return (${js}); })()`;
      if (await evalRaw(ws, W(`!!document.querySelector('.gg-side')`)).catch(() => false)) { E = (js) => evalRaw(ws, W(js)); break; }
      ws.close();
    }
    if (!E) await sleep(500);
  }
  check('P1 webview 帧连接', !!E);
  if (!E) process.exit(1);
  // 防假通过守卫：webview 脚本在面板创建时内联进 HTML——实例若是旧包启动的，断言的是旧代码
  const liveLen = await E(`document.querySelector('script[nonce]')?.textContent?.length ?? -1`);
  const diskLen = fs.readFileSync('out/webview.js', 'utf8').length;
  check('P1 webview 运行的 = 当前 out/webview.js（内联脚本长度一致）', liveLen === diskLen, `${liveLen} vs ${diskLen}`);

  // 可见行池（虚拟滚动：display:none 的池化行剔除）；行缺失返回 'ROW-MISS' 防假通过
  const VISIBLE_ROWS = `[...document.querySelectorAll('.gg-row')].filter(r => r.style.display !== 'none')`;
  const rowBySubject = (frag) => `${VISIBLE_ROWS}.find(r => (r.querySelector('.gg-subject')?.textContent || '').includes('${frag}'))`;
  const rowClass = (frag) => `(() => { const r = ${rowBySubject(frag)}; if (!r) return 'ROW-MISS'; return r.className; })()`;
  const pushChipOf = (frag) => `(() => { const r = ${rowBySubject(frag)}; if (!r) return 'ROW-MISS'; return (r.querySelector('.gg-chip.push .gg-chip-text')?.textContent) || null; })()`;
  /** 行样式落点：::after 边界线（style/content）与行底色 */
  const rowStyle = (frag) => `(() => { const r = ${rowBySubject(frag)}; if (!r) return null; const a = getComputedStyle(r, '::after'); return { after: a.borderBottomStyle + '/' + a.content, bg: getComputedStyle(r).backgroundColor }; })()`;
  const has = (cls, name) => new RegExp('(^|\\s)' + name + '(\\s|$)').test(String(cls));
  const detailState = `(() => {
    const rows = [...document.querySelectorAll('.gg-detail .gg-sum-row')];
    const r = rows.find(x => /远端状态|Remote state/i.test(x.querySelector('.gg-sum-label')?.textContent || ''));
    if (!r) return null;
    const v = r.querySelector('.gg-sum-value');
    return { text: v?.textContent || '', cls: v?.className || '' };
  })()`;
  const clickRow = (frag) => `(() => { const r = ${rowBySubject(frag)}; if (!r) return false; r.click(); return true; })()`;
  /** 点行并等详情远端状态匹配 re（行缺失/点击未注册各重试） */
  const clickAndWait = async (frag, re) => {
    for (let i = 0; i < 3; i++) {
      if (!(await E(clickRow(frag)))) { await sleep(800); continue; }   // 行未就绪
      if (await waitEval(E, `(${detailState}) && ${re}.test(${detailState}.text)`, 8000)) {
        return await E(detailState);
      }
      await sleep(500);   // 点击偶发未注册：重试
    }
    return null;
  };

  check('P1 列表渲染(≥5 行,默认 local 范围)', await waitEval(E, `${VISIBLE_ROWS}.length >= 5`, 45000));
  // 开跑先刷新一次：支持夹具原地重置（不动工作区文件）后的重跑，确保列表反映当前引用
  await E(`(() => { const btn = [...document.querySelectorAll('.gg-tb-btn')].find(b => /刷新|refresh/i.test(b.title || '')); if (btn) btn.click(); return !!btn; })()`);

  // ---------------- P2：git 侧硬校验 ----------------
  const u1 = (spawnSync('git', ['-C', WORK, 'log', '--format=%H', '--grep=^U1'], { encoding: 'utf8' }).stdout || '').trim();
  const u2 = (spawnSync('git', ['-C', WORK, 'log', '--format=%H', '-1'], { encoding: 'utf8' }).stdout || '').trim();
  const unpushedOut = spawnSync('git', ['-C', WORK, 'rev-list', 'HEAD', '--branches', '--not', '--remotes'], { encoding: 'utf8' });
  const unpushed = (unpushedOut.stdout || '').split('\n').map(s => s.trim()).filter(Boolean).sort();
  check('P2 rev-list 未推送集合 = {U1,U2}（R1/c1..c3 不在）', unpushed.length === 2 && unpushed.join() === [u1, u2].sort().join(),
    unpushed.map(s => s.slice(0, 7)).join(','));
  const filesU1 = spawnSync('git', ['-C', WORK, 'show', '--name-status', '--format=', 'HEAD~1'], { encoding: 'utf8' });
  check('P2 U1 文件变更 = A added.txt / M base.txt / D keep.txt', /^A\s+added\.txt$/m.test(filesU1.stdout) && /^M\s+base\.txt$/m.test(filesU1.stdout) && /^D\s+keep\.txt$/m.test(filesU1.stdout), filesU1.stdout.trim().replace(/\n/g, '; '));

  // ---------------- P3：未推送范围样式（Issue #123） ----------------
  await sleep(1500);   // 等 pushed 标志随 repoState 到达并重填行
  const u1Cls = await E(rowClass('U1 local'));
  const u2Cls = await E(rowClass('U2 head local'));
  check('P3 U2/U1 行带 .unpushed（未推送区底色）', has(u2Cls, 'unpushed') && has(u1Cls, 'unpushed'), `${u2Cls} | ${u1Cls}`);
  check('P3 仅 U1（顶部连续区末行）带 .push-boundary', has(u1Cls, 'push-boundary') && !has(u2Cls, 'push-boundary'), `${u1Cls} | ${u2Cls}`);
  const u1Cap = await E(pushChipOf('U1 local'));
  check('P3 U1 行边界徽标 =「↑ 以上未推送」', /以上未推送|Unpushed above/i.test(String(u1Cap)), String(u1Cap));
  const u2Chip = await E(pushChipOf('U2 head local'));
  check('P3 U2 行（区内其余行）不挂逐行徽标', u2Chip === null, String(u2Chip));
  for (const frag of ['c1 base', 'c2 mid', 'c3 tip']) {
    const cls = await E(rowClass(frag));
    const v = await E(pushChipOf(frag));
    check(`P3 ${frag} 行无底色/边界/徽标`, !has(cls, 'unpushed') && !has(cls, 'push-boundary') && v === null, `${cls} | chip=${v}`);
  }
  const stU1 = await E(rowStyle('U1 local'));
  const stU2 = await E(rowStyle('U2 head local'));
  const stC3 = await E(rowStyle('c3 tip'));
  check('P3 边界行行底虚线（::after dashed），c 行无', !!stU1 && /^dashed\//.test(stU1.after) && !!stC3 && /^none\/none$/.test(stC3.after), `${stU1?.after} | ${stC3?.after}`);
  check('P3 未推送行底色有淡橙、c 行透明', !!stU2 && !!stC3 && stU2.bg !== stC3.bg && stU2.bg !== 'rgba(0, 0, 0, 0)', `${stU2?.bg} | ${stC3?.bg}`);

  // ---------------- P4：U2 详情=未推送 ----------------
  const stU2d = await clickAndWait('U2 head local', `/未推送|Not pushed/i`);
  check('P4 U2 详情=未推送(push-pending)', !!stU2d && /push-pending/.test(stU2d.cls), JSON.stringify(stU2d));

  // ---------------- P5：c1 详情=已推送 ----------------
  const stC1 = await clickAndWait('c1 base', `/已推送|Pushed/i`);
  check('P5 c1 详情=已推送(push-ok)', !!stC1 && /push-ok/.test(stC1.cls), JSON.stringify(stC1));

  // ---------------- P7：详情双击去向（Issue #124） ----------------
  const stU1d = await clickAndWait('U1 local', `/未推送|Not pushed/i`);
  check('P7 选中 U1（详情=未推送）', !!stU1d && /push-pending/.test(stU1d.cls), JSON.stringify(stU1d));
  const FILES = `[...document.querySelectorAll('.gg-dfiles .gg-file')]`;
  check('P7 U1 详情文件行 = 5', await waitEval(E, `${FILES}.length === 5`, 8000));
  const fileStatus = (p) => `(() => { const r = ${FILES}.find(x => x._path === '${p}'); return r ? (r.querySelector('.gg-st')?.textContent || '') : 'ROW-MISS'; })()`;
  check('P7 文件行状态 added=A / base=M / keep=D',
    (await E(fileStatus('added.txt'))) === 'A' && (await E(fileStatus('base.txt'))) === 'M' && (await E(fileStatus('keep.txt'))) === 'D',
    [await E(fileStatus('added.txt')), await E(fileStatus('base.txt')), await E(fileStatus('keep.txt'))].join('/'));
  /** 工作台侧（主页面 target，非 webview 帧）：激活编辑器组的活动页签与编辑器类型 */
  const activeEditor = () => page.evaluate(() => {
    const group = document.querySelector('.editor-group-container.active');
    if (!group) return null;
    const tab = [...group.querySelectorAll('.tab')].find(t => t.classList.contains('active'));
    const label = (tab?.querySelector('a')?.getAttribute('aria-label') || tab?.textContent || '').trim();
    const inst = group.querySelector('.editor-instance');
    const diff = !!inst?.querySelector('.monaco-diff-editor');
    return { label, diff, text: !diff && !!inst?.querySelector('.monaco-editor .view-lines') };
  }).catch(() => null);
  const dblFile = async (p) => {
    await focusGitBoard();   // 上一步打开的编辑器页签在前台：先把 GitBoard 切回前台再操作 webview
    await sleep(600);
    return E(`(() => { const r = ${FILES}.find(x => x._path === '${p}'); if (!r) return false; r.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return true; })()`);
  };
  /** 等工作台活动页签标题匹配 re 且满足 pred（编辑器正文渲染完成才算数——页签先于正文出现） */
  const waitEditor = async (re, pred, timeout = 12000) => {
    let last = null;
    for (let t = 0; t < timeout; t += 400) {
      last = await activeEditor();
      if (last && re.test(last.label) && !/GitBoard/i.test(last.label) && pred(last)) return last;
      await sleep(400);
    }
    return last;
  };
  check('P7 双击 added.txt(A) 已派发', await dblFile('added.txt'));
  const edA = await waitEditor(/added\.txt/, ed => ed.text && !ed.diff);
  check('P7 双击 A 文件 → 打开普通文本编辑器（非差异编辑器）', !!edA && edA.text && !edA.diff, JSON.stringify(edA));
  check('P7 双击 base.txt(M) 已派发', await dblFile('base.txt'));
  const edM = await waitEditor(/base\.txt/, ed => ed.diff);
  check('P7 双击 M 文件 → 打开差异编辑器', !!edM && edM.diff, JSON.stringify(edM));
  check('P7 双击 keep.txt(D) 已派发', await dblFile('keep.txt'));
  const edD = await waitEditor(/keep\.txt/, ed => ed.diff);
  check('P7 双击 D 文件 → 打开差异编辑器（文件已删，无可开之文件）', !!edD && edD.diff, JSON.stringify(edD));
  // 回退路径（代码评审补充）：U1 新增、后来从工作区移除的两个文件
  check('P7 双击 gone-later.txt(A, 文本, 工作区已无) 已派发', await dblFile('gone-later.txt'));
  const edS = await waitEditor(/gone-later\.txt/, ed => ed.text && !ed.diff);
  check('P7 文本 A 且工作区已无 → 回退该提交版本的只读快照（普通文本编辑器，非差异）', !!edS && edS.text && !edS.diff, JSON.stringify(edS));
  check('P7 双击 gone-bin.dat(A, 二进制, 工作区已无) 已派发', await dblFile('gone-bin.dat'));
  const edB = await waitEditor(/gone-bin\.dat/, ed => ed.diff);
  check('P7 二进制 A 且工作区已无 → 回退差异编辑器（二进制没有可读的文本快照）', !!edB && edB.diff, JSON.stringify(edB));

  // ---------------- P8：截图留档 ----------------
  await focusGitBoard();
  for (let i = 0; i < 4; i++) { if (!(await dismissSignIn())) break; await sleep(600); }   // 引导弹窗可能延迟弹出：截图前再清一次
  await sleep(1200);
  fs.mkdirSync('.playwright-mcp', { recursive: true });
  await page.screenshot({ path: '.playwright-mcp/e2e-40-unpushed-boundary.png' }).catch(e => console.log('shot-1-fail', e.message));
  check('P8 截图 e2e-40-unpushed-boundary.png 已生成', fs.existsSync('.playwright-mcp/e2e-40-unpushed-boundary.png'));
  // 列表区放大图（按视口比例裁剪提交图上部：未推送区 + 边界行 + 已推送行），便于核对虚线与徽标细节
  const vp = await page.evaluate(() => [window.innerWidth, window.innerHeight]).catch(() => [2000, 1250]);
  await page.screenshot({
    path: '.playwright-mcp/e2e-40-unpushed-boundary-zoom.png',
    clip: { x: Math.round(vp[0] * 0.19), y: Math.round(vp[1] * 0.138), width: Math.round(vp[0] * 0.606), height: Math.round(vp[1] * 0.182) },
  }).catch(e => console.log('shot-zoom-fail', e.message));

  // ---------------- P9：真实 push → 刷新（工具栏 .gg-tb-btn）→ 底色与边界全消 ----------------
  const pushRes = spawnSync('git', ['-C', WORK, 'push', '-q', 'origin', 'main'], { encoding: 'utf8' });
  check('P9 git push origin main', pushRes.status === 0, (pushRes.stderr || '').trim());
  const clicked = await E(`(() => { const btn = [...document.querySelectorAll('.gg-tb-btn')].find(b => /刷新|refresh/i.test(b.title || '')); if (btn) { btn.click(); return true; } return false; })()`);
  check('P9 找到并点击刷新按钮', clicked === true);
  const gone = await waitEval(E, `!${VISIBLE_ROWS}.some(r => r.classList.contains('unpushed') || r.classList.contains('push-boundary') || r.querySelector('.gg-chip.push'))`, 25000);
  check('P9 push 后刷新：底色/边界/徽标全消', gone);
  // 已打开的详情（选中的 U1）远端状态须随刷新同步为「已推送」——不能停在旧的「未推送」
  const detailSynced = await waitEval(E, `(${detailState}) && /已推送|Pushed/i.test(${detailState}.text)`, 6000);
  check('P9 push 后刷新：已打开详情的远端状态同步为已推送（无需重新选中）', detailSynced, JSON.stringify(await E(detailState)));
  await sleep(800);
  await page.screenshot({ path: '.playwright-mcp/e2e-40-after-push.png' }).catch(e => console.log('shot-2-fail', e.message));
  const bareMain = (spawnSync('git', ['-C', BARE, 'rev-parse', '--short', 'main'], { encoding: 'utf8' }).stdout || '').trim();
  check('P9 bare main=U2(推送落地)', bareMain === u2.slice(0, 7), bareMain + ' vs ' + u2.slice(0, 7));

  const fail = results.filter(r => !r.pass).length;
  console.log(`\n${fail === 0 ? 'ALL PASS' : 'HAS FAIL'} | ${results.length - fail}/${results.length}`);
  process.exit(fail === 0 ? 0 : 1);   // 只 exit，不 b.close()（会杀宿主）
})().catch(e => { console.error('FATAL', e); process.exit(1); });
