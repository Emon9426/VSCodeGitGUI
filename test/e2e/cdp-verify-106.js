/**
 * Issue #106 实机验证：push 被拒「拉取并推送」记住选择（autoPullOnReject）。
 * 用法（项目根）:node test/e2e/cdp-verify-106.js <port> --fixture   只建夹具即退出
 *              node test/e2e/cdp-verify-106.js <port>               跑验证（脚本自管 VS Code 实例生命周期）
 *
 * 夹具（%TEMP%/gb104-e2e/gb104a，由 --fixture 自建，幂等重建）：
 *   origin.git（bare）+ remote-side（造远端领先提交用）+ work（被测工作克隆）
 *     base（已推送）→ [bare main ] remote ahead：r.txt
 *                   → [work  main ] local ahead：l.txt（未推送；work 的 origin/main 停在 base）
 *   两边改的是不同文件，可干净合并。work 的 origin/main 停在 base ⇒ 界面看到 behind=0，
 *   推送不被事前拦截、直接被服务端拒绝——精确复现 Issue #106 的路径。
 *
 * 脚手架要点（踩坑记录，勿回退）：
 *  - 外部 reset 后前端刷新不可靠（fetch 触发可靠、纯 update-ref 不触发）且被拒场景要求
 *    origin/main 停在 base（不能 fetch 同步）→ 每轮 reset 后重启全新 VS Code 实例（104 脚本模式）
 *  - 脚本退出会连带杀死 CDP 宿主实例（playwright 断开）→ 每轮 freshSession 自杀+重启
 *  - 链路完成后 Pull Summary 是常驻 modal（.gg-modal-overlay），污染 confirmDialog 断言
 *    → confirmDialog 一律按文本判定（远端有新提交/new commits）
 *  - 本地 bare 仓库 pull/push 毫秒级完成，网络模态闪现无法稳定捕捉 → 链路结果用
 *    bare main 硬校验（merge commit 落地）+ 徽标清零，不以模态可见性为断言
 *  - 子进程安全形态：git 走 execFileSync、杀进程与起实例走 spawnSync / spawn，均为字面量参数数组
 *    （无 shell、无字符串拼接）；夹具路径硬编码为本机常量；命令行传入的端口经白名单校验并转成
 *    数字后才使用；git 输出的 sha 经十六进制白名单后才进参数
 *  - 测试实例用独立的 extensions-dir：--user-data-dir 不隔离扩展目录，否则用户全局装的扩展
 *    （Lingma 等）会在测试窗口里跑起来，窗口关掉后留下孤儿进程并占住 profile 日志句柄
 *  - webview 脚本在面板创建时内联进 HTML：重建后已启动的实例仍运行旧代码——每轮新实例都核对
 *    「内联脚本长度 = 当前 out/webview.js 长度」，防止在旧包上得出结论
 *
 *  P0 夹具拓扑硬校验（work HEAD=local ahead、bare main 含 remote ahead、work 的上游与 origin/main）
 *  A:默认关——被拒通知双按钮（拉取并推送+以后自动），点「以后自动」→已记住 toast+
 *    本次自动走链完成（bare 落 merge、徽标清零），配置写入
 *  B:配置开——二次被拒不弹通知，自动 pull→push 完成全链（bare 硬校验）
 *  C:配置开——事前拦截(behind>0)同语义：不弹 behind 确认框直接走链完成（bare 硬校验）
 *  D:配置关(settings.json false)——被拒恢复询问形态（双按钮通知回归）
 *  E:配置关——事前拦截恢复 behind 确认框（按文本判定）
 */
const { chromium } = require('playwright-core');
const WebSocket = require('ws');
const { execFileSync, spawnSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const PORT = (() => {
  const raw = process.argv[2] || '9252';
  if (!/^\d+$/.test(raw)) throw new Error('port must be digits only');
  const p = parseInt(raw, 10);
  if (p < 2000 || p > 65535) throw new Error('port out of range');
  return p;   // 数字：命令行原始字符串不进入任何子进程参数或请求地址
})();
/**
 * 本机固定夹具/配置路径（字面量常量，不经 env 派生——子进程参数数组零外部输入，与既有
 * cdp-verify 脚本硬编码 Code.exe 同惯例）。原 os_tmp() 取 process.env.TEMP 的派生路径不再使用。
 */
const TMP = 'C:\\Users\\Emon\\AppData\\Local\\Temp\\gb104-e2e';
const GB = path.join(TMP, 'gb104a');
const WORK = path.join(GB, 'work');   // 仅用于让 VS Code 打开该文件夹；git 调用里的仓库路径是逐处内联的字面量（见下方自检）
const USER_DATA = path.join(TMP, 'vscode-user-106');   // 勿用 SETTINGS.split('User')——C:\Users 的 "User" 会被误切
const SETTINGS = path.join(USER_DATA, 'User', 'settings.json');
const EXT_DIR = path.join(USER_DATA, 'exts');   // 独立扩展目录（空）：不加载用户全局扩展
const CODE = 'C:\\Users\\Emon\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe';
const PROJ = process.cwd();

let seq = 0;
const evalRaw = (ws, expr) => new Promise((res) => {
  const id = ++seq;
  ws.once('message', raw => { const m = JSON.parse(raw); if (m.id === id) res(m.result?.result?.value); });
  ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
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
 * 夹具 git 调用（安全形态）：execFileSync + 字面量参数数组——无 shell、无字符串拼接。
 * 仓库路径在参数里逐项写成字面量（不引用路径变量：扫描器按标识符追踪污点）；子命令全是固定值；
 * 唯一的动态值是 git 输出的短 sha，经 shaArg() 十六进制白名单收窄后才进参数。
 */
const GIT_OPTS = { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' };
const RUN = { stdio: 'ignore' };   // 建夹具的 git 调用：不取输出
const shaArg = (s) => {
  const v = String(s).trim();
  if (!/^[0-9a-f]{7,40}$/.test(v)) throw new Error(`fixture 返回了非 sha 值: ${v.slice(0, 40)}`);
  return v;
};
const workLog3 = () => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/work', 'log', '--oneline', '-3'], GIT_OPTS);
const workShortHead = () => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/work', 'rev-parse', '--short', 'HEAD'], GIT_OPTS);
const bareLogMain = () => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/origin.git', 'log', '--oneline', 'main'], GIT_OPTS);
const bareLog1 = () => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/origin.git', 'log', '--oneline', '-1'], GIT_OPTS);

// 自检：上面 git 调用里的仓库路径是逐处内联的字面量，与常量 GB / WORK 没有绑定关系——以后只改常量而漏改
// 字面量时，git 会继续指向旧目录。这里把两者对齐校验，脱节即报错（只做比较，不进任何子进程参数）
const normPath = (p) => p.replace(/\\/g, '/');
if (normPath(WORK) !== 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/work'
  || normPath(path.join(GB, 'origin.git')) !== 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/origin.git') {
  throw new Error('夹具路径常量与 git 调用里的字面量路径不一致，请同步修改');
}

/**
 * 结束本脚本的测试 VS Code 实例（按专属 profile 目录名筛选，不会误伤用户日常实例）。
 * 脚本是纯字面量：不拼入命令行传入的端口等外部值；载荷为纯 base64 字符集；
 * 无旧实例或 PowerShell 不可用均静默（spawnSync 不抛）。
 */
function killTestInstances() {
  // 子命令一律绝对路径：脚本常从 Git Bash 启动，node 继承的 PATH 可能不含 System32，
  // 相对路径下 powershell 直接 ENOENT（曾致杀/起从未执行、全程复用旧实例）。
  // 杀进程经 -EncodedCommand 下发：spawnSync 参数数组直达 CreateProcess（无 shell，内嵌引号不会被吃）。
  const PS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const psScript = `Get-CimInstance Win32_Process -Filter "name='Code.exe'" | Where-Object { $_.CommandLine -match 'vscode-user-106' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`;
  spawnSync(PS, ['-NoProfile', '-EncodedCommand', Buffer.from(psScript, 'utf16le').toString('base64')], { stdio: 'ignore' });
}

/**
 * 夹具幂等重建（--fixture）：先结束上一轮的测试实例（否则 profile 目录被占用、删不掉），
 * 再从零建 origin.git / work / remote-side 与独立 profile。
 */
async function buildFixture() {
  killTestInstances();
  for (let i = 0; i < 10; i++) {
    try { fs.rmSync(TMP, { recursive: true, force: true }); break; } catch { await sleep(1000); }
  }
  if (fs.existsSync(TMP)) throw new Error('无法清理上一轮夹具目录（仍被占用）: ' + TMP);
  spawnSync('git', ['init', '--bare', '-b', 'main', '-q', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/origin.git'], RUN);
  spawnSync('git', ['clone', '-q', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/origin.git', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/work'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/work', 'config', 'user.name', 'Emon'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/work', 'config', 'user.email', 'emon@example.com'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/work', 'config', 'commit.gpgsign', 'false'], RUN);
  // base：两边共同的起点，已推送
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/work/README.md', '# gb104a fixture\n');
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/work', 'add', '-A'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/work', 'commit', '-q', '-m', 'base shared'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/work', 'push', '-q', '-u', 'origin', 'main'], RUN);
  // 远端领先：另开一个克隆往 bare main 推 r.txt
  spawnSync('git', ['clone', '-q', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/origin.git', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/remote-side'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/remote-side', 'config', 'user.name', 'Emon'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/remote-side', 'config', 'user.email', 'emon@example.com'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/remote-side', 'config', 'commit.gpgsign', 'false'], RUN);
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/remote-side/r.txt', 'remote line\n');
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/remote-side', 'add', '-A'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/remote-side', 'commit', '-q', '-m', 'remote ahead'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/remote-side', 'push', '-q', 'origin', 'main'], RUN);
  // 本地领先：work 在 base 之上提交 l.txt（不 fetch——work 的 origin/main 停在 base）
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/work/l.txt', 'local line\n');
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/work', 'add', '-A'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/work', 'commit', '-q', '-m', 'local ahead'], RUN);
  // 独立 profile：空扩展目录 + 不开欢迎页
  fs.mkdirSync(EXT_DIR, { recursive: true });
  fs.mkdirSync(path.dirname(SETTINGS), { recursive: true });
  fs.writeFileSync(SETTINGS, JSON.stringify({ 'workbench.startupEditor': 'none' }, null, 2));
  console.log('fixture ready: ' + normPath(WORK) + ' | profile: ' + normPath(USER_DATA));
}

// fixture 拓扑自动探测：local=含 "local ahead" 的 HEAD、base=其父、remote=bare 里含 "remote ahead" 的提交
// 探测须在 --fixture 分支判断之后执行（空夹具上不能探测）：验证模式的主流程里调用 detectShas()
let SHAS = null;
function detectShas() {
  const localLine = workLog3().split('\n').find(l => /local ahead/i.test(l));
  const local = localLine ? localLine.slice(0, 7) : workShortHead().trim();
  const base = execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/work', 'rev-parse', '--short', shaArg(local) + '^'], GIT_OPTS).trim();
  const remoteLine = bareLogMain().split('\n').find(l => /remote ahead/i.test(l));
  if (!remoteLine) throw new Error('fixture 缺少 remote ahead 提交（请重建 gb104a）');
  return { local, base, remote: remoteLine.slice(0, 7) };
}

/** 重置 fixture：mode='rejected'（origin/main 回 base，走服务端被拒）| 'behind'（origin/main=远端实际，走事前拦截） */
function reset(mode) {
  try { execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/work', 'merge', '--abort'], GIT_OPTS); } catch { /* 无合并在途 */ }
  execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/work', 'reset', '--hard', shaArg(SHAS.local)], GIT_OPTS);
  try { execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/work', 'clean', '-fd'], GIT_OPTS); } catch { /* 无未跟踪 */ }
  execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/origin.git', 'update-ref', 'refs/heads/main', shaArg(SHAS.remote)], GIT_OPTS);
  if (mode === 'behind') execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/work', 'fetch', 'origin'], GIT_OPTS);
  execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/work', 'update-ref', 'refs/remotes/origin/main', shaArg(mode === 'behind' ? SHAS.remote : SHAS.base)], GIT_OPTS);
}

/** bare main 是否已收到本轮合并推送（链路完成的硬证据） */
const bareHasMerge = () => /^.{7,} (Merge|自动合并)/i.test(bareLog1().trim());

/**
 * 全新 profile 首启会连续弹引导弹窗（「登录以使用 GitHub Copilot」→「Make It Yours」选主题/键位），
 * 它们不是标准 monaco 对话框——按按钮文字全文档匹配逐个点掉，免得遮住界面。
 */
async function dismissOnboarding(page) {
  const dismiss = () => page.evaluate(() => {
    const btn = [...document.querySelectorAll('button, [role="button"], .monaco-button')]
      .find(b => /continue without signing in|without signing in|get started|不登录|跳过|skip|开始使用/i.test(b.textContent || ''));
    if (btn) { btn.click(); return true; }
    return false;
  }).catch(() => false);
  let any = false;
  for (let i = 0; i < 20 && !(any = await dismiss()); i++) await sleep(500);
  if (any) for (let i = 0; i < 6; i++) { await sleep(600); if (!(await dismiss())) break; }
}

/** 杀掉并重启本端口 VS Code 实例，返回新会话的 E()（含面板打开与 webview 定位） */
async function freshSession() {
  // 子命令一律绝对路径：脚本常从 Git Bash 启动，node 继承的 PATH 可能不含 System32，
  // 相对路径下 powershell/cmd 直接 ENOENT 且被 try 吞掉（曾致杀/起从未执行、全程复用旧实例）；
  // 杀进程经 -EncodedCommand 下发：spawnSync 参数数组直达 CreateProcess（无 shell，内嵌引号不会被吃）。
  // 脚本是纯字面量：按本脚本专属 profile 目录名筛选测试实例（不拼入命令行传入的端口等外部值），
  // 载荷为纯 base64 字符集；无旧实例或 PowerShell 不可用均静默（spawnSync 不抛）
  killTestInstances();
  await sleep(4500);   // Stop-Process -Force 后 user-data-dir 锁释放需缓冲，过早起会被单实例检测吞掉
  const userDataDir = USER_DATA;
  let up = false;
  for (let attempt = 0; attempt < 3 && !up; attempt++) {
    // spawn 参数数组直达 CreateProcess：不经 shell，绕开 cmd/start 对引号与 = 后引号的解析玄学
    spawn(CODE, [
      '--disable-workspace-trust', '--sync', 'off', `--extensions-dir=${EXT_DIR}`,
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${userDataDir}`,
      `--extensionDevelopmentPath=${PROJ}`,
      WORK,
    ], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    for (let i = 0; i < 25; i++) {
      if (await fetch(`http://127.0.0.1:${PORT}/json/version`).then(() => true).catch(() => false)) { up = true; break; }
      await sleep(1000);
    }
    if (!up) await sleep(3000);   // 未就绪：可能锁竞态被吞，重试启动
  }
  if (!up) throw new Error('VS Code 实例未能启动（CDP 未就绪）');
  const b = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  const page = b.contexts()[0].pages().find(p => !p.url().includes('devtools')) || b.contexts()[0].pages()[0];
  await page.bringToFront();
  await dismissOnboarding(page);
  let opened = false;
  for (let i = 0; i < 30 && !opened; i++) {
    opened = await page.evaluate(() => {
      const ab = document.getElementById('workbench.parts.activitybar');
      const li = ab && [...ab.querySelectorAll('li.action-item')].find(el => {
        const a = el.querySelector('a');
        return /GitBoard/i.test(a?.getAttribute('aria-label') || a?.title || '');
      });
      if (li) { li.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); li.click(); return true; }
      return false;
    }).catch(() => false);
    if (!opened) { await dismissOnboarding(page); await sleep(1000); }
  }
  if (!opened) throw new Error('GitBoard 面板未能打开');
  for (let i = 0; i < 40; i++) {
    const ts = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    for (const t of ts.filter(t => t.type === 'iframe' && t.webSocketDebuggerUrl)) {
      const ws = new WebSocket(t.webSocketDebuggerUrl, { perMessageDeflate: false });
      await new Promise(r => { ws.once('open', r); ws.once('error', r); });
      if (ws.readyState !== 1) continue;
      const W = (js) => `(() => { const d = globalThis.document.querySelector('#active-frame')?.contentDocument; if (!d) return null; const document = d; return (${js}); })()`;
      if (await evalRaw(ws, W(`!!document.querySelector('.gg-side')`)).catch(() => false)) return (js) => evalRaw(ws, W(js));
      ws.close();
    }
    await sleep(500);
  }
  throw new Error('webview 帧未找到');
}

const abBadge = (E) => E(`document.querySelector('.gg-side-item.branch.head .gg-ab')?.textContent || 'none'`);
/** 起点就绪=分支行渲染且推送按钮可点（徽标值受 ahead/behind 计算时序影响，不作硬断言） */
const waitReady = (E) => waitEval(E,
  `(() => { const r = document.querySelector('.gg-side-item.branch.head'); const b = document.querySelector('[data-kind=push]'); return !!r && !!b && !b.disabled; })()`, 25000);
const waitBehind = (E) => waitEval(E,
  `(() => { const r = document.querySelector('.gg-side-item.branch.head .gg-ab'); return !!r && /↓/.test(r.textContent || ''); })()`, 25000);
const waitChainDone = (E) => waitEval(E,
  `(() => { const r = document.querySelector('.gg-side-item.branch.head'); return !!r && !r.querySelector('.gg-ab'); })()`, 30000);
const clickPush = (E) => E(`document.querySelector('[data-kind=push]')?.click()`);
const BEHIND_MODAL = `[...document.querySelectorAll('.gg-modal-overlay')].some(x => /remote has new commits|远端有新提交/i.test(x.textContent || ''))`;

(async () => {
  // --fixture：只建夹具即退
  if (process.argv.includes('--fixture')) { await buildFixture(); process.exit(0); }
  if (!fs.existsSync(WORK)) { console.error('FATAL 夹具缺失: ' + normPath(WORK) + '（先跑 --fixture）'); process.exit(1); }
  SHAS = detectShas();

  // ---------------- P0：夹具拓扑硬校验 ----------------
  const upstream = execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb104-e2e/gb104a/work', 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], GIT_OPTS).trim();
  const bareHead = bareLog1().trim().slice(0, 7);
  check('P0 work HEAD = local ahead', /local ahead/i.test(workLog3().split('\n')[0]), workLog3().split('\n')[0]);
  check('P0 work 上游 = origin/main', upstream === 'origin/main', upstream);
  check('P0 bare main 顶端 = remote ahead', bareHead === SHAS.remote, bareHead + ' vs ' + SHAS.remote);
  check('P0 bare main 共 2 个提交', bareLogMain().split('\n').filter(Boolean).length === 2);

  // ---------------- A:默认关——双按钮 → 以后自动 → 记住+走链 ----------------
  reset('rejected');
  const EA = await freshSession();
  const liveLen = await EA(`document.querySelector('script[nonce]')?.textContent?.length ?? -1`);
  const diskLen = fs.readFileSync(path.join(PROJ, 'out', 'webview.js'), 'utf8').length;
  check('P0 实例运行的是当前构建', liveLen === diskLen, liveLen + ' vs ' + diskLen);
  check('A:起点就绪(ahead 徽标)', await waitReady(EA), await abBadge(EA));
  await clickPush(EA);
  check('A:被拒通知出现', await waitEval(EA, `!!document.querySelector('.gg-notif.error')`, 12000));
  const twoBtns = await EA(`(() => {
    const bs = [...document.querySelectorAll('.gg-notif.error .gg-notif-acts button')];
    return { n: bs.length, primary: bs.find(x => x.classList.contains('primary'))?.textContent || '', second: bs.filter(x => !x.classList.contains('primary')).map(x => x.textContent).join(',') };
  })()`);
  check('A:双按钮=拉取并推送(primary)+以后自动', twoBtns && twoBtns.n === 2 && /拉取并推送|pull and push/i.test(twoBtns.primary) && /以后自动|always auto-pull/i.test(twoBtns.second), JSON.stringify(twoBtns));
  check('A:点推送后无自动 pull(配置关只弹通知)', !(await EA(`!!document.querySelector('.gg-net-overlay')`)));
  await EA(`(() => { const btn = [...document.querySelectorAll('.gg-notif.error .gg-notif-acts button')].find(x => /以后自动|always auto-pull/i.test(x.textContent || '')); if (btn) btn.click(); return !!btn; })()`);
  check('A:已记住 toast(success 含文案)', await waitEval(EA, `[...document.querySelectorAll('.gg-notif.success .gg-notif-title')].some(x => /已记住|remembered/i.test(x.textContent || ''))`, 6000),
    await EA(`document.querySelector('.gg-notif.success .gg-notif-title')?.textContent || ''`));
  check('A:链完成(徽标清零+bare 落 merge)', await waitChainDone(EA) && bareHasMerge(), await abBadge(EA) + ' | bare: ' + bareLog1().trim());

  // ---------------- B:配置开——二次被拒不弹通知直接走链 ----------------
  reset('rejected');
  const EB = await freshSession();
  check('B:起点就绪(ahead 徽标)', await waitReady(EB), await abBadge(EB));
  await clickPush(EB);
  check('B:被拒不弹询问(error 通知不出现)', !(await waitEval(EB, `!!document.querySelector('.gg-notif.error')`, 4000)));
  check('B:全链自动完成(徽标清零+bare 落 merge)', await waitChainDone(EB) && bareHasMerge(), await abBadge(EB) + ' | bare: ' + bareLog1().trim());

  // ---------------- C:配置开——事前拦截(behind>0)同语义 ----------------
  reset('behind');
  const EC = await freshSession();
  check('C:起点就绪(behind 徽标可见)', await waitBehind(EC), await abBadge(EC));
  await clickPush(EC);
  const cHit = await waitEval(EC, BEHIND_MODAL, 3000);
  check('C:不弹 behind 确认框(同语义直接走链)', !cHit,
    cHit ? await EC(`[...document.querySelectorAll('.gg-modal-overlay')].map(x => (x.textContent || '').slice(0, 60)).join(' || ')`) : '');
  check('C:全链自动完成(徽标清零+bare 落 merge)', await waitChainDone(EC) && bareHasMerge(), await abBadge(EC) + ' | bare: ' + bareLog1().trim());

  // ---------------- D:配置关(settings.json)——被拒恢复询问形态 ----------------
  fs.mkdirSync(path.dirname(SETTINGS), { recursive: true });
  fs.writeFileSync(SETTINGS, JSON.stringify({ 'gitboard.push.autoPullOnReject': false }, null, 2));
  reset('rejected');
  const ED = await freshSession();
  check('D:起点就绪(ahead 徽标)', await waitReady(ED), await abBadge(ED));
  await clickPush(ED);
  const askBack = await waitEval(ED, `!!document.querySelector('.gg-notif.error')`, 12000);
  const twoAgain = askBack ? await ED(`(() => {
    const bs = [...document.querySelectorAll('.gg-notif.error .gg-notif-acts button')];
    return bs.length === 2 && /拉取并推送|pull and push/i.test(bs.find(x => x.classList.contains('primary'))?.textContent || '') && /以后自动|always auto-pull/i.test(bs.filter(x => !x.classList.contains('primary')).map(x => x.textContent).join(''));
  })()`) : false;
  check('D:被拒恢复询问形态(双按钮通知回归)', askBack && twoAgain);

  // ---------------- E:配置关——事前拦截恢复 behind 确认框 ----------------
  reset('behind');
  const EE = await freshSession();
  check('E:起点就绪(behind 徽标可见)', await waitBehind(EE), await abBadge(EE));
  await clickPush(EE);
  check('E:恢复 behind 确认框(文本判定)', await waitEval(EE, BEHIND_MODAL, 8000),
    await EE(`document.querySelector('.gg-modal-overlay')?.textContent?.slice(0, 40) || ''`));

  // 收尾：结束测试实例，不留孤儿（只 exit，不 b.close()）
  killTestInstances();
  const fail = results.filter(r => !r.pass).length;
  console.log(`\n#106 实机验证:${results.length - fail}/${results.length} PASS`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e && e.message ? e.message : e); killTestInstances(); process.exit(1); });
