/**
 * 实机验证环境（Issue #125 起提供）：给 attach-only 的实机 CDP 脚本补上「夹具自建 + 实例生命周期」。
 *
 *   node test/e2e/gb-e2e-env.js <scenario>      （项目根运行；先 npm run build）
 *
 * 做什么：① 按场景重建夹具 ② 起一个隔离的 VS Code 实例（本仓库扩展以开发模式加载，独立 profile +
 * 空扩展目录）③ 把端口交给对应的 cdp-verify-*.js ④ 进程退出时经 CDP Browser.close 结束测试实例。
 * 这些脚本此前要靠人工备夹具、手工起实例才能跑（夹具随 %TEMP% 清理丢失后即无法重跑）。
 *
 * 场景：
 *   64    Issue #64  切分支后文件页自动跟随（main/feature 双分支）        → cdp-verify-64.js
 *   9     Issue #9   工作副本多选批量 + 编辑器保存实时刷新                  → cdp-verify-9.js
 *   115   Issue #115 侧栏「推送此分支」右键哪行推哪行（bare 远端 + 多分支） → cdp-verify-115.js
 *   7     Issue #7   冲突解决全链路（停在 merge 冲突态的夹具，含网络挂起对照） → cdp-verify-7.js
 *
 * 约定与踩坑（勿回退）：
 *  - 子进程参数全字面量内联：git / Code.exe 调用的程序与每一项参数都是字面量（参数数组直达
 *    CreateProcess，无 shell、无字符串拼接、无命令行外部输入）——场景名只用来选分支
 *  - 实例由本脚本拉起，「运行的是当前构建」靠开跑前核对 out/ 产物不早于 src/ 源码来保证
 *    （webview 脚本在面板创建时内联进 HTML，旧实例不会自动换新代码）
 *  - 面板由被测脚本自己打开：活动栏按钮再点一次=收起侧栏，本脚本不代开，只点掉首启引导弹窗
 *  - 视图按钮一律用 .gg-viewseg-btn[data-view=graph|work|files] 定位（#125），不按文案匹配
 *  - 测试实例用独立的 extensions-dir：--user-data-dir 不隔离扩展目录，否则用户全局装的扩展
 *    会在测试窗口里跑起来，窗口关掉后留下孤儿进程
 */
const { chromium } = require('playwright-core');
const WebSocket = require('ws');
const { spawnSync, spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const WORK = 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work';
const USER_DATA = 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/vscode-user';   // profile 跨场景复用：首启引导只出现一次
const EXT_DIR = 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/exts';            // 空扩展目录
const RUN = { stdio: 'ignore' };                                              // 建夹具的 git 调用：不取输出
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 自检：下方 git 调用里的仓库路径是逐处内联的字面量，与常量 WORK 没有绑定关系——以后只改常量而漏改
// 字面量时，git 会继续指向旧目录。脱节即报错（只做比较，不进任何子进程参数）
if (WORK !== 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work') {
  throw new Error('夹具路径常量与 git 调用里的字面量路径不一致，请同步修改');
}

// ---------------------------------------------------------------------------
// 夹具（每个场景一个 build：字面量路径 + 字面量参数）
// ---------------------------------------------------------------------------

/** Issue #64：main（docs/ src/ README.md）与 feature（lib/ src/ README.md feature.txt，无 docs） */
function buildV64() {
  spawnSync('git', ['init', '-b', 'main', '-q', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'config', 'user.name', 'Emon'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'config', 'user.email', 'emon@example.com'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'config', 'commit.gpgsign', 'false'], RUN);
  fs.mkdirSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/docs', { recursive: true });
  fs.mkdirSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/src', { recursive: true });
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/README.md', '# gb64 fixture');
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/docs/guide.md', '# guide');
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/src/app.md', '# app');
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/src/util.md', '# util');
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'add', '-A'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'commit', '-q', '-m', 'c1 main base'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'checkout', '-q', '-b', 'feature'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'rm', '-rq', 'docs'], RUN);
  fs.mkdirSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/lib', { recursive: true });
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/lib/x.md', '# x');
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/feature.txt', 'feature');
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'add', '-A'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'commit', '-q', '-m', 'c2 feature'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'checkout', '-q', 'main'], RUN);
}

/** Issue #9：已暂存 s1.md；未暂存 u1-u3.md；v.md 干净（脚本 A4 在编辑器里改它） */
function buildV9() {
  spawnSync('git', ['init', '-b', 'main', '-q', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'config', 'user.name', 'Emon'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'config', 'user.email', 'emon@example.com'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'config', 'commit.gpgsign', 'false'], RUN);
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/s1.md', 'base s1');
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/u1.md', 'base u1');
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/u2.md', 'base u2');
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/u3.md', 'base u3');
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/v.md', 'base v');
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'add', '-A'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'commit', '-q', '-m', 'base'], RUN);
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/s1.md', 'staged change');
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'add', 's1.md'], RUN);
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/u1.md', 'unstaged change u1');
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/u2.md', 'unstaged change u2');
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/u3.md', 'unstaged change u3');
}

/** Issue #115：bare 远端 + 工作克隆（HEAD=main）。main 本地领先 1（未推）；dev 有上游、本地领先 1；
 *  topic 无上游；stale 有上游、领先 1 且落后 1（分叉，remote-side 推过）。profile 预置
 *  autoPullOnReject=true（验证「非当前分支被拒不自动化、当前分支被拒仍自动走链」的对照） */
function buildV115() {
  spawnSync('git', ['init', '--bare', '-b', 'main', '-q', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/origin.git'], RUN);
  spawnSync('git', ['clone', '-q', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/origin.git', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'config', 'user.name', 'Emon'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'config', 'user.email', 'emon@example.com'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'config', 'commit.gpgsign', 'false'], RUN);
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/README.md', '# gb115 fixture');
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'add', '-A'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'commit', '-q', '-m', 'c1 base main'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'push', '-q', '-u', 'origin', 'main'], RUN);
  // dev：d1 已推（建立上游 origin/dev），d2 未推 → 本地领先 1
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'checkout', '-q', '-b', 'dev'], RUN);
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/dev.txt', 'dev one');
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'add', '-A'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'commit', '-q', '-m', 'd1 dev one'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'push', '-q', '-u', 'origin', 'dev'], RUN);
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/dev.txt', 'dev two');
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'add', '-A'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'commit', '-q', '-m', 'd2 dev two'], RUN);
  // topic：从未推送、无上游
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'checkout', '-q', '-b', 'topic', 'main'], RUN);
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/topic.txt', 'topic one');
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'add', '-A'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'commit', '-q', '-m', 't1 topic one'], RUN);
  // stale：s1 已推；本地再提交 s2（未推），远端随后被另一个克隆推进 r1 → 领先 1 且落后 1（分叉），
  // 拉取必须产生合并提交——「检出并拉取推送」走的是合并路径而不是快进
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'checkout', '-q', '-b', 'stale', 'main'], RUN);
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/stale.txt', 'stale one');
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'add', '-A'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'commit', '-q', '-m', 's1 stale one'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'push', '-q', '-u', 'origin', 'stale'], RUN);
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/stale-local.txt', 'stale local change');
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'add', '-A'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'commit', '-q', '-m', 's2 stale local'], RUN);
  spawnSync('git', ['clone', '-q', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/origin.git', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'config', 'user.name', 'Emon'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'config', 'user.email', 'emon@example.com'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'config', 'commit.gpgsign', 'false'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'checkout', '-q', 'stale'], RUN);
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side/remote-stale.txt', 'remote stale change');
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'add', '-A'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'commit', '-q', '-m', 'r1 remote stale'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'push', '-q', 'origin', 'stale'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'fetch', '-q', 'origin'], RUN);
  // 回到 main 并留一个未推送提交：验证推 dev 时不会把当前分支推出去
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'checkout', '-q', 'main'], RUN);
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/main.txt', 'main local');
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'add', '-A'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'commit', '-q', '-m', 'm2 main local'], RUN);
  // 测试 profile：autoPullOnReject 开（场景 E 的对照：当前分支被拒仍自动走链）
  fs.mkdirSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/vscode-user/User', { recursive: true });
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/vscode-user/User/settings.json',
    JSON.stringify({ 'workbench.startupEditor': 'none', 'gitboard.push.autoPullOnReject': true }, null, 2));
}

/** Issue #7：bare 远端 + 工作克隆停在 merge 冲突态。text.md（文本）/ logo.png（二进制）/ big.js（12000 行）
 *  三个文件两边各改了同一处；chain.txt 两边一致（脚本 L6 / L7 再制造分叉）。profile 预置
 *  autoPullOnReject=true（验证「拉取并推送遇冲突自动暂停」） */
function buildV7() {
  const base = Array.from({ length: 12000 }, (_, i) => 'var n' + i + ' = ' + i + ';');
  spawnSync('git', ['init', '--bare', '-b', 'main', '-q', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/origin.git'], RUN);
  spawnSync('git', ['clone', '-q', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/origin.git', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'config', 'user.name', 'Emon'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'config', 'user.email', 'emon@example.com'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'config', 'commit.gpgsign', 'false'], RUN);
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/README.md', '# gb7 fixture');
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/text.md', 'line1\nline2\nline3\n');
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/chain.txt', 'chain base\n');
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/big.js', base.join('\n') + '\n');
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/logo.png', Buffer.from('89504e470d0a1a0a' + '0011223344556677'.repeat(8), 'hex'));
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'add', '-A'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'commit', '-q', '-m', 'c1 base'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'push', '-q', '-u', 'origin', 'main'], RUN);
  // 远端：另一个克隆改了同样三处。二进制的两个冲突侧都必须含 NUL——产品的二进制判定只看现存两侧
  // 的内容是否含 NUL（与 git 的启发式一致），基线含 NUL 不算；否则会被当成文本会话
  spawnSync('git', ['clone', '-q', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/origin.git', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'config', 'user.name', 'Emon'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'config', 'user.email', 'emon@example.com'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'config', 'commit.gpgsign', 'false'], RUN);
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side/text.md', 'line1\nREMOTE line2\nline3\n');
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side/logo.png', Buffer.from('89504e470d0a1a0a' + 'dead0000'.repeat(16), 'hex'));
  base[5999] = 'var n5999 = 5999; // REMOTE BIG';
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side/big.js', base.join('\n') + '\n');
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'add', '-A'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'commit', '-q', '-m', 'r1 remote changes'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'push', '-q', 'origin', 'main'], RUN);
  // 本地：同样三处改成了别的内容
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/text.md', 'line1\nLOCAL line2\nline3\n');
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/logo.png', Buffer.from('89504e470d0a1a0a' + 'cafe0000'.repeat(12), 'hex'));
  base[5999] = 'var n5999 = 5999; // LOCAL BIG';
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/big.js', base.join('\n') + '\n');
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'add', '-A'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'commit', '-q', '-m', 'l1 local changes'], RUN);
  // 本地合并远端 → 冲突（git 以非零退出，正是脚本要的起点）
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'fetch', '-q', 'origin'], RUN);
  spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'merge', 'origin/main'], RUN);
  fs.mkdirSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/vscode-user/User', { recursive: true });
  fs.writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/vscode-user/User/settings.json',
    JSON.stringify({ 'workbench.startupEditor': 'none', 'gitboard.push.autoPullOnReject': true }, null, 2));
}

const BUILDS = { '64': buildV64, '9': buildV9, '115': buildV115, '7': buildV7 };

// ---------------------------------------------------------------------------
// 构建新鲜度 / 实例生命周期
// ---------------------------------------------------------------------------

const PROJ = 'D:/01_WorkSpace/01_Project/09_GitGraph';

/** 目录下（递归）满足 keep 的文件的最新修改时间 */
function newestMtime(dir, keep) {
  let max = 0;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) max = Math.max(max, newestMtime(p, keep));
    else if (keep(p)) max = Math.max(max, fs.statSync(p).mtimeMs);
  }
  return max;
}

/** 开跑前核对 out/ 产物不早于对应源码（防在旧构建上得出结论）；返回第一条过期原因或 null */
function staleBuild() {
  const src = path.join(PROJ, 'src');
  const ui = path.join(src, 'ui');
  const pkg = fs.statSync(path.join(PROJ, 'package.json')).mtimeMs;
  const checks = [
    ['out/extension.js', Math.max(pkg, newestMtime(src, p => p.endsWith('.ts') && !p.startsWith(ui + path.sep)))],
    ['out/webview.js', newestMtime(ui, p => p.endsWith('.ts'))],
    ['out/webview.css', newestMtime(ui, p => p.endsWith('.css'))],
  ];
  for (const [rel, srcMtime] of checks) {
    const out = path.join(PROJ, rel);
    if (!fs.existsSync(out)) return rel + ' 不存在';
    if (fs.statSync(out).mtimeMs < srcMtime) return rel + ' 早于源码（' + new Date(srcMtime).toISOString() + '）';
  }
  return null;
}

/**
 * 经 CDP 结束占用本端口的 VS Code 实例（上一轮异常退出留下的孤儿，或本轮收尾）。
 * 没人在监听则静默返回。浏览器级 ws 地址取自本机 DevTools 端点，使用前按固定前缀 + 十六进制字符白名单校验。
 */
async function closeInstanceOnPort() {
  let wsUrl = '';
  try { wsUrl = String((await (await fetch('http://127.0.0.1:9254/json/version')).json()).webSocketDebuggerUrl || ''); } catch { return; }
  const prefix = 'ws://127.0.0.1:9254/devtools/browser/';
  const tail = wsUrl.startsWith(prefix) ? wsUrl.slice(prefix.length) : '';
  if (!tail || [...tail].some(c => !'0123456789abcdef-'.includes(c))) return;
  await new Promise(resolve => {
    const ws = new WebSocket(wsUrl, { perMessageDeflate: false });
    ws.once('open', () => { ws.send(JSON.stringify({ id: 1, method: 'Browser.close' })); setTimeout(resolve, 1500); });
    ws.once('error', resolve);
  });
  for (let i = 0; i < 10; i++) {
    const alive = await fetch('http://127.0.0.1:9254/json/version').then(() => true).catch(() => false);
    if (!alive) return;
    await sleep(1000);
  }
}

/**
 * 全新 profile 首启会连续弹引导弹窗（「登录以使用 GitHub Copilot」→「Make It Yours」选主题/键位），
 * 它们不是标准 monaco 对话框——按按钮文字全文档匹配逐个点掉，免得遮住界面或抢走键盘焦点。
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

let child = undefined;   // 本轮拉起的实例主进程（退出兜底用）

/** 起测试实例并等 CDP 就绪（playwright 连接保持到进程结束：connectOverCDP 的 close 会关掉远端宿主） */
async function launch() {
  if (USER_DATA !== 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/vscode-user'
    || EXT_DIR !== 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/exts') {
    throw new Error('profile / 扩展目录常量与 launch 里的字面量不一致，请同步修改');
  }
  await closeInstanceOnPort();
  await sleep(3000);   // 上一个实例释放 user-data-dir 锁需要缓冲，过早起会被单实例检测吞掉
  fs.mkdirSync(EXT_DIR, { recursive: true });
  const settings = path.join(USER_DATA, 'User', 'settings.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  if (!fs.existsSync(settings)) fs.writeFileSync(settings, JSON.stringify({ 'workbench.startupEditor': 'none' }, null, 2));
  let up = false;
  for (let attempt = 0; attempt < 3 && !up; attempt++) {
    // 程序与每一项参数都是字面量：spawn 参数数组直达 CreateProcess（不经 shell）。
    // 调试端口必须等号形式（空格形式会落到随机端口）
    child = spawn('C:/Users/Emon/AppData/Local/Programs/Microsoft VS Code/Code.exe', [
      '--disable-workspace-trust',
      '--sync', 'off',
      '--extensions-dir=C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/exts',
      '--user-data-dir=C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/vscode-user',
      '--remote-debugging-port=9254',
      '--extensionDevelopmentPath=D:/01_WorkSpace/01_Project/09_GitGraph',
      'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work',
    ], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    for (let i = 0; i < 25; i++) {
      if (await fetch('http://127.0.0.1:9254/json/version').then(() => true).catch(() => false)) { up = true; break; }
      await sleep(1000);
    }
    if (!up) await sleep(3000);   // 未就绪：可能锁竞态被吞，重试启动
  }
  if (!up) throw new Error('VS Code 实例未能启动（CDP 未就绪）');
  const b = await chromium.connectOverCDP('http://127.0.0.1:9254');
  const page = b.contexts()[0].pages().find(p => !p.url().includes('devtools')) || b.contexts()[0].pages()[0];
  await page.bringToFront();
  await dismissOnboarding(page);
}

/** 把端口交给被测脚本：require 的模块路径一律字面量——场景名只用来选分支，不进 require / 子进程参数 */
function handOver(name) {
  switch (name) {
    case '64': process.argv = [process.argv[0], __filename, '9254']; require('./cdp-verify-64.js'); return;
    case '9': process.argv = [process.argv[0], __filename, '9254']; require('./cdp-verify-9.js'); return;
    case '115': process.argv = [process.argv[0], __filename, '9254']; require('./cdp-verify-115.js'); return;
    case '7': process.argv = [process.argv[0], __filename, '9254']; require('./cdp-verify-7.js'); return;
    default: throw new Error('未知场景: ' + name);
  }
}

(async () => {
  // 进程怎么退出都兜底结束本轮拉起的实例主进程（'exit' 事件处理须同步）
  process.on('exit', () => { try { if (child) child.kill(); } catch { /* 已退出 */ } });
  process.on('SIGINT', () => process.exit(130));

  const name = process.argv[2];
  const build = BUILDS[name];
  if (!build) {
    console.error('用法: node test/e2e/gb-e2e-env.js <scenario>    场景见文件头注释: ' + Object.keys(BUILDS).join(' / '));
    process.exit(2);
  }
  const stale = staleBuild();
  if (stale) { console.error('FATAL 构建产物过期，先 npm run build：' + stale); process.exit(1); }

  await closeInstanceOnPort();   // 上一轮留下的实例占着夹具目录，先关掉
  await sleep(3000);
  // 夹具目录：work + 场景 115 的 bare 远端与 remote-side（上一轮的实例已关，仍占用则重试）
  const dirs = [WORK, 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/origin.git', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side'];
  for (let i = 0; i < 10; i++) {
    let busy = false;
    for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { busy = true; } }
    if (!busy) break;
    await sleep(1000);
  }
  for (const d of dirs) {
    if (fs.existsSync(d)) throw new Error('无法清理上一轮夹具目录（仍被占用）: ' + d);
  }
  fs.mkdirSync(WORK, { recursive: true });
  build();
  const head = execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'log', '--oneline', '--all'], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' }).trim();
  console.log('[env] 场景 ' + name + ' 夹具就绪: ' + WORK);
  console.log('[env] 提交: ' + head.split('\n').join(' | '));

  await launch();
  console.log('[env] 测试实例已启动（CDP 端口 9254），交给被测脚本');

  // 被测脚本结束时调 process.exit——包一层：先经 CDP 关掉测试实例再退出（优雅关闭，不留孤儿进程）。
  // 宿主关闭后残留连接产生的拒绝不影响退出码
  const rawExit = process.exit.bind(process);
  let exiting = false;
  process.exit = code => {
    if (exiting) return;
    exiting = true;
    process.on('unhandledRejection', () => undefined);
    closeInstanceOnPort().finally(() => rawExit(code));
  };
  setTimeout(() => { console.error('FATAL 被测脚本 8 分钟未结束'); process.exit(1); }, 8 * 60 * 1000).unref();

  handOver(name);
})().catch(e => { console.error('FATAL', e && e.message ? e.message : e); process.exit(1); });
