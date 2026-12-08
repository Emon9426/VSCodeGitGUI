/** 批量运行 test/e2e/*.html harness（document.title = 'e2e:PASS|FAIL' 报告）
 *
 * 视图切换按钮的定位约定（Issue #125）——harness 与实机 CDP 脚本一律用稳定锚点：
 *     .gg-viewseg-btn[data-view=graph|work|files]
 * 不要按按钮文案匹配。文案会随版本改名、随界面语言切换：v0.37.0 把「工作副本」更名「文件状态」后，
 * 按子串「文件」找文件页会误中工作视图、按旧名找不到按钮，17 个实机脚本静默失效（?.click() 不报错）。
 * 「纯提交」是开关（再点回提交图），不带 data-view，用 .gg-scope-btn.pure 定位；
 * 工具栏网络按钮同理用 [data-kind=fetch|pull|push]。
 */
const { chromium } = require('playwright-core');
const path = require('path');

(async () => {
  const exeDir = 'C:/Users/Emon/AppData/Local/ms-playwright/chromium-1234';
  const fs = require('fs');
  const cand = fs.readdirSync(exeDir).find(d => d.startsWith('chrome-win'));
  const exe = path.join(exeDir, cand || 'chrome-win', 'chrome.exe');
  const b = await chromium.launch({ executablePath: exe });
  const page = await b.newPage();
  const list = ['harness.html', 'harness-boot.html', 'harness-detail.html', 'harness-files.html', 'harness-lanes.html',
    'harness-op.html', 'harness-v11.html', 'harness-v13.html', 'harness-diag.html',
    // Issue #51/#52/#53：Pull 摘要表格化+历史 / 作者过滤 lane 泄漏 / ref 徽标省略号
    // Issue #55：工作副本目录头 Checkbox 文件夹级全选
    // Issue #59/#60/#61：工具栏 PR/历史按钮 + 文件页双击回退
    // Issue #11/#12：日期筛选空页熔断 + 继续扫描入口
    // Issue #9：工作副本多选批量操作（暂存/取消暂存/放弃/删除）
    'harness-psum-table.html', 'harness-author-filter.html', 'harness-chip-ellipsis.html', 'harness-work-dircheck.html', 'harness-prbtn-hist-dblclick.html', 'harness-scanfuse.html', 'harness-work-multi.html',
    // Issue #84：侧栏分支树图标体系（SVG 槽位/对齐网格/计数胶囊/折叠交互）
    // Issue #87/#88/#89：选择器图标体系 + checkout 多选批量（串行驱动全链路）+ 本地操作阻塞模态
    // Issue #92：「纯提交」并入范围分段器第 4 段（视图开关，正交生效）
    'harness-side-icons.html', 'harness-bp-icons.html', 'harness-scope-pure.html',
    // Issue #112：跨分支拉取 From 选择器（Pull 按钮/侧栏入口/预选/搜索/refspec rpc）
    // Issue #123：提交图未推送范围样式（未推送区底色 / 推送边界行虚线+徽标 / 零散行逐行徽标 / 全已推送与未知无标记）
    // Issue #124：提交详情双击去向（新增开文件本体 / 其余开差异编辑器 / 工作区缺文件回退只读快照 / 单击与右键不变）
    'harness-pullfrom.html', 'harness-push-boundary.html', 'harness-detail-dblclick.html',
    // Issue #115：侧栏「推送此分支」所见即所得（非当前分支 refspec / 无上游确认 / 落后引导检出并拉取推送 /
    // 被拒分诊不作用于当前分支 / 重试沿用目标）
    'harness-push-branch.html',
    // Issue #109：续推链 / 冲突挂起链的裁决只认 pull 落定帧（在途帧与 opResult 之后的非落定帧不消费、
    // 冲突裁决不被「干净」旧快照作废、失败作废、合并未完成保守作废）
    'harness-push-chain.html',
    // Issue #7：冲突解决 + 完成合并后的推送确认条不被状态刷新收走（提交后询问的原有让位规则不变、
    // 已无可推才让位、换仓库收起）
    'harness-push-resolve-bar.html'];
  let fails = 0;
  // 命令行给了文件名则只跑这些（如 node test/e2e/run-harnesses.js harness-push-branch.html），否则跑全套
  const names = process.argv.slice(2).filter(a => /\.html$/.test(a));
  for (const h of (names.length ? names : list)) {
    try {
      await page.goto('http://127.0.0.1:8917/test/e2e/' + h, { waitUntil: 'load', timeout: 15000 });
      await page.waitForFunction(() => /-e2e:/.test(document.title) || document.title.startsWith('e2e:'), null, { timeout: 30000 });
      const t = await page.title();
      console.log(h, '=>', t.slice(4).slice(0, 120));
      // harness-detail/v13 以 'DONE' 表示通过，其余用 'PASS'
      if (!/PASS|^.{0,4}e2e:DONE|:DONE/.test(t)) fails++;
    } catch (e) { console.log(h, '=> ERROR', e.message.slice(0, 80)); fails++; }
  }
  await b.close();
  console.log(fails ? 'HARNESS-FAIL x' + fails : 'HARNESS-ALL-PASS');
  process.exit(fails ? 1 : 0);
})();
