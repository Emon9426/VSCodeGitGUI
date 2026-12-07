#!/usr/bin/env bash
# GitBoard Issue 修复工作流（规范见 docs/issue-workflow.md）
#
#   start  <N> [slug]            为 Issue N 创建分支（gh issue develop + 关联分支）并切换
#   commit <msg> [N ...]         提交暂存区，footer 自动附加 Refs #N（N 缺省取分支主 Issue）
#   pr     [title] [选项]        typecheck+test 全绿后建 PR，自动汇总 Refs → Closes
#                                 选项: --dry-run 仅打印、--skip-test 跳过测试门槛
#   merge                        squash 合并当前分支的 PR、删分支、切回 main 并拉取
#                                 （合并结果以 GitHub API 为准；本地同步失败自动改走 SSH 443）
#   preflight                    无人值守开工自检：网络、登录、门禁模式、市场查询、工作区状态
#
# 没有 push 子命令，也不应有：Mimosa 的 Git 门禁按 Bash 命令文本识别 git push 才触发扫描，
# 把推送藏进脚本等于绕过安全扫描。推送一律直接执行 git push（断网回退配方见 docs/issue-workflow.md §6）。
#
# 网络：本机到 github.com 的 HTTPS 会整段时间不通，而 SSH 443 始终可用。本脚本里凡经网络的步骤
# 都按「先 origin（HTTPS），失败改走 SSH 443」处理；SSH 地址由 origin 推导，remote 配置永不改动。
# 注意 HTTPS 的典型故障是低速挂住而不是立刻失败：自己的 git 调用走 GIT_HTTP，会拉起 git 的 gh 调用
# 走 gh_git（带时长上限），否则「失败才回退」永远等不到（#140）。
set -euo pipefail
BASE="main"
if command -v gh >/dev/null 2>&1; then GH="gh"; else GH="C:/Users/Emon/.zcode/tools/gh/bin/gh.exe"; fi
GIT_SSH="ssh -o BatchMode=yes -o ConnectTimeout=20"
EXTENSION_ID="EmonZhang3438.gitboard"
# git 经 HTTPS 时的停滞保护：连接挂住时 30 秒内速度低于 1KB/s 即判失败，转走备用通道
GIT_HTTP="git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=30"

die() { echo "错误: $*" >&2; exit 1; }
trap 'echo "issue-flow: 命令失败于第 $LINENO 行" >&2' ERR
usage() { sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

# gh_git <最长秒数> <gh 子命令及参数…>：带停滞保护的 gh 调用（#140）。
# gh 会拉起本地 git——issue develop 建好远端分支后的 fetch、pr merge 之后的 checkout + pull——
# 而本机到 github.com 的 HTTPS 典型故障是低速挂住而不是立刻失败。不加保护时这些调用永不返回，
# 调用方的 SSH 443 回退就永远等不到（无人值守会卡死：实测挂了 3 分钟以上不报错）。
# 限定时长，并让 gh 拉起的 git 带低速中断（GIT_CONFIG_* 环境变量对子进程 git 生效），
# 挂起于是转成非零退出。黑洞代理对照：旧脚本挂住 >2 分钟，加保护后在时限内回退。
gh_git() {  # gh_git <最长秒数> <gh 子命令…>
  local limit="$1"; shift
  timeout "$limit" env GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=http.lowSpeedLimit GIT_CONFIG_VALUE_0=1000 \
    GIT_CONFIG_KEY_1=http.lowSpeedTime GIT_CONFIG_VALUE_1=30 "$GH" "$@"
}

slugify() {  # 从文本提取小写 ASCII 词，最多 4 个，用 - 连接；无则输出空
  # 注意：不能在管道中用 head 截断（pipefail 下 SIGPIPE 会静默杀死脚本），先落变量
  local words
  words=$(tr '[:upper:]' '[:lower:]' <<<"$1" | grep -oE '[a-z0-9]+' || true)
  [ -n "$words" ] && echo "$words" | head -n 4 | paste -sd - -
  return 0
}

current_issue() {  # 从当前分支名解析主 Issue 号（无匹配返回空，不触发 set -e）
  git branch --show-current | grep -oE '^issue?-[0-9]+' | grep -oE '[0-9]+' | head -1 || true
}

remote_branch_alive() {  # 校验远端分支真实存在：本地 remote-tracking ref 可能是已删分支的残影
  "$GH" api "repos/:owner/:repo/git/refs/heads/$1" >/dev/null 2>&1
}

# ---------- 网络备用通道 ----------

ssh_url_of() {  # 由 origin 地址推出 ssh.github.com:443 形态（如 ssh://git@ssh.github.com:443/owner/repo）
  # 读原始配置而非 git remote get-url：后者返回的是经 url.<x>.insteadOf 重写后的地址
  local u path
  u=$(git config --get remote.origin.url 2>/dev/null || true)
  [ -n "$u" ] || die "没有名为 origin 的远程，无法推导 SSH 备用地址"
  path="${u#*github.com[:/]}"; path="${path%.git}"
  [ -n "$path" ] || die "无法从 origin 地址推导仓库路径: $u"
  echo "ssh://git@ssh.github.com:443/$path"
}

fetch_ssh() {  # fetch_ssh <refspec>：经 SSH 443 抓取到本地（最多 3 次）
  local url i
  url=$(ssh_url_of)
  for i in 1 2 3; do
    if GIT_SSH_COMMAND="$GIT_SSH" git fetch "$url" "$1" >/dev/null 2>&1; then return 0; fi
    sleep 5
  done
  return 1
}

sync_main() {  # 本地 main 追上 origin/main：先 origin（HTTPS），失败改走 SSH 443
  git switch "$BASE" >/dev/null 2>&1 || git switch "$BASE"
  if $GIT_HTTP pull --ff-only >/dev/null 2>&1; then return 0; fi
  echo "origin（HTTPS）拉取失败，改走 SSH 443"
  fetch_ssh "+refs/heads/$BASE:refs/remotes/origin/$BASE" || die "HTTPS 与 SSH 443 均无法同步 $BASE"
  git merge --ff-only "origin/$BASE" >/dev/null 2>&1 || die "本地 $BASE 无法快进到 origin/$BASE（有分叉？）"
}

# ---------- 子命令 ----------

cmd_start() {
  local n="${1:?用法: start <N> [slug]}" slug="${2:-}" branch existing
  if git show-ref --verify --quiet "refs/heads/issue-${n}"; then
    branch="issue-${n}"
  elif [ -n "$slug" ]; then
    branch="issue-${n}-${slug}"
  else
    # 未给 slug：若远端恰好只有一个 issue-N-* 分支，直接复用，避免重复建分支
    # 注意：for-each-ref 不带通配符的模式只匹配完整 ref 或斜杠边界前缀，必须带 *
    existing=$(git for-each-ref --format='%(refname:short)' "refs/remotes/origin/issue-${n}-*" | sed 's|^origin/||')
    if [ "$(grep -c . <<<"$existing" || true)" -eq 1 ]; then
      branch="$existing"
    else
      slug=$(slugify "$("$GH" issue view "$n" --json title --jq '.title' 2>/dev/null || true)")
      branch="issue-${n}${slug:+-$slug}"
    fi
  fi
  if git show-ref --verify --quiet "refs/heads/$branch"; then
    git switch "$branch" && echo "已切换到 $branch（复用本地分支）"
  elif git show-ref --verify --quiet "refs/remotes/origin/$branch" && remote_branch_alive "$branch"; then
    git switch "$branch" && echo "已切换到 $branch（复用远端分支）"
  else
    # gh issue develop 建好远端分支后会顺手经 HTTPS fetch 一次——网络不通时整条命令失败，
    # 但远端分支与 Issue 关联其实已建成。以 API 核实为准，再改走 SSH 443 拉取。
    # #140：必须经 gh_git 调用——HTTPS 低速挂住时 gh 不会自己失败，没有时长上限就永远等不到回退
    if ! gh_git 120 issue develop "$n" --base "$BASE" --name "$branch"; then
      remote_branch_alive "$branch" || die "gh issue develop 失败，且远端分支 $branch 未建成"
      echo "gh issue develop 的本地步骤失败（多为 HTTPS 不通），远端分支已建成，改走 SSH 443 拉取"
      fetch_ssh "+refs/heads/$branch:refs/remotes/origin/$branch" || die "远端分支 $branch 无法拉取到本地"
    fi
    git switch "$branch" && echo "已切换到 $branch（Issue #$n 已挂关联分支）"
  fi
}

cmd_commit() {
  local msg="${1:?用法: commit <msg> [N ...]}"; shift || true
  local nums=("$@") footer="" n
  if [ ${#nums[@]} -eq 0 ]; then
    n=$(current_issue)
    [ -n "$n" ] || die "无法从分支名解析 Issue 号，请显式传入: commit \"<msg>\" <N>"
    nums=("$n")
  fi
  for n in "${nums[@]}"; do
    case "$n" in ''|*[!0-9]*) die "非法 Issue 号: $n";; esac
    footer+="Refs #${n}"$'\n'
  done
  git commit -m "$msg" -m "$(printf '%s' "$footer")"
}

cmd_pr() {
  local title="" dry=0 skip=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --dry-run) dry=1 ;;
      --skip-test) skip=1 ;;
      -h|--help) usage ;;
      *) [ -n "$title" ] && die "标题只能有一个: $title / $1"; title="$1" ;;
    esac
    shift
  done
  local head; head=$(git branch --show-current)
  [ "$head" = "$BASE" ] && die "当前在 $BASE，请先切到 Issue 分支"
  local verify="- [ ] 未执行（--skip-test）"
  if [ "$skip" -eq 0 ]; then
    npm run typecheck && npm run test
    verify="- [x] npm run typecheck + npm run test"
  fi

  # 汇总分支上全部 commit 的 Refs #N（去重升序）；空匹配时 grep 退 1，须 || true 兜底走友好报错
  local nums; nums=$(git log "$BASE..HEAD" --format=%B | grep -oE 'Refs #[0-9]+' | grep -oE '[0-9]+' | sort -un || true)
  [ -n "$nums" ] || die "分支提交中没有找到 Refs #N，请用 commit 子命令提交"

  local body="" n t titles=""
  for n in $nums; do
    t=$("$GH" issue view "$n" --json title --jq '.title' 2>/dev/null || echo "")
    titles+="#$n "
    body+="Closes #${n}${t:+ $t}"$'\n'
  done
  [ -n "$title" ] || title="fix: ${titles% }"

  body="## 关联 Issue"$'\n'$'\n'"$body"$'\n'"## 验证"$'\n'$'\n'"$verify"$'\n'
  if [ "$dry" -eq 1 ]; then
    echo "== PR 标题 =="; echo "$title"; echo "== PR Body =="; echo "$body"; return
  fi
  "$GH" pr create --base "$BASE" --head "$head" --title "$title" --body "$body"
}

cmd_merge() {
  local head; head=$(git branch --show-current)
  [ "$head" != "$BASE" ] || die "当前在 $BASE，请先切到要合并的 Issue 分支"
  local pr; pr=$("$GH" pr view "$head" --json number --jq .number 2>/dev/null || true)
  [ -n "$pr" ] || die "分支 $head 没有对应的 PR"
  # gh 合并后会顺手清理本地分支并经 HTTPS 快进 main——网络不通时这部分失败，但远端合并可能已经成功。
  # 所以不看 gh 的退出码，合并是否成功只认 API 查询结果。
  # #140：经 gh_git 调用——合并后那次 HTTPS 拉取低速挂住时 gh 同样不会自己失败
  if ! gh_git 180 pr merge "$pr" --squash --delete-branch; then
    echo "gh pr merge 返回非零，改用 API 核实合并结果…"
  fi
  local state; state=$("$GH" pr view "$pr" --json state,mergeCommit --jq '"\(.state) \(.mergeCommit.oid // "")"' 2>/dev/null || true)
  case "$state" in
    MERGED\ *) echo "PR #$pr 已合并（squash）：${state#MERGED }" ;;
    *) die "PR #$pr 未合并成功（API 返回状态：${state%% *}）" ;;
  esac
  sync_main
  # gh 的本地分支清理同样依赖网络：没清掉就由这里兜底
  if git show-ref --verify --quiet "refs/heads/$head"; then git branch -D "$head" >/dev/null 2>&1 || true; fi
  echo "本地 $BASE 已同步：$(git rev-parse --short "$BASE")"
}

# ---------- 无人值守开工自检 ----------

PF_FAIL=0
PF_WARN=0
pf_ok()   { echo "  [通过] $*"; }
pf_warn() { echo "  [提醒] $*"; PF_WARN=$((PF_WARN+1)); }
pf_fail() { echo "  [失败] $*"; PF_FAIL=$((PF_FAIL+1)); }

cmd_preflight() {
  PF_FAIL=0; PF_WARN=0
  echo "== 仓库 =="
  local br dirty
  br=$(git branch --show-current 2>/dev/null || true)
  pf_ok "当前分支：${br:-（detached HEAD）}"
  dirty=$(git status --porcelain | wc -l)
  if [ "$dirty" -eq 0 ]; then pf_ok "工作区干净"; else pf_warn "工作区有 $dirty 处未提交改动——无人值守流程要求开工前先把存量改动提交并推送"; fi

  echo "== GitHub =="
  if "$GH" auth status >/dev/null 2>&1; then pf_ok "gh 已登录"; else pf_fail "gh 未登录（gh auth status 失败）"; fi
  if "$GH" api repos/:owner/:repo --jq .full_name >/dev/null 2>&1; then pf_ok "GitHub API 可达"; else pf_fail "GitHub API 不可达（gh 命令都无法工作）"; fi
  local https=0 ssh=0
  if timeout 30 $GIT_HTTP ls-remote --exit-code origin "refs/heads/$BASE" >/dev/null 2>&1; then https=1; pf_ok "HTTPS（origin）可达"; else pf_warn "HTTPS（origin）此刻不通：git push / git pull 需按文档 §6 改走 SSH 443"; fi
  if timeout 40 env GIT_SSH_COMMAND="$GIT_SSH" git ls-remote --exit-code "$(ssh_url_of)" "refs/heads/$BASE" >/dev/null 2>&1; then ssh=1; pf_ok "SSH 443 备用通道可达"; fi
  if [ "$ssh" -eq 0 ]; then
    if [ "$https" -eq 1 ]; then pf_warn "SSH 443 不通：当前只能走 HTTPS，HTTPS 中断时会卡住"; else pf_fail "HTTPS 与 SSH 443 均不通：无法推送"; fi
  fi
  local open
  open=$("$GH" pr list --state open --json number,headRefName --jq '.[] | "#\(.number) \(.headRefName)"' 2>/dev/null | tr '\n' ' ' || true)
  if [ -n "${open// /}" ]; then pf_warn "已有开放 PR：$open——合并前检查是否与本次改动重叠"; else pf_ok "没有其它开放 PR"; fi

  echo "== 安全门禁（Mimosa） =="
  case "${MIMOSA_GIT_GATE_MODE:-}" in
    warn) pf_ok "Git 门禁为只报告模式（MIMOSA_GIT_GATE_MODE=warn）" ;;
    ask)  pf_warn "Git 门禁为 ask 模式：无人值守会停下来等确认，建议改为 warn" ;;
    *)    pf_fail "MIMOSA_GIT_GATE_MODE=${MIMOSA_GIT_GATE_MODE:-未设置}——git push 会被 src/git/executor.ts:73 的已知误报拦截。处置：setx MIMOSA_GIT_GATE_MODE warn，然后重启 ZCode" ;;
  esac

  echo "== 构建与发布工具 =="
  pf_ok "node $(node -v 2>/dev/null || echo 缺失)，npm $(npm -v 2>/dev/null || echo 缺失)"
  if [ -x node_modules/.bin/vsce ]; then pf_ok "项目本地 vsce 可用"; else pf_fail "node_modules/.bin/vsce 不存在（先 npm install）"; fi
  local market local_ver
  market=$(npx vsce show "$EXTENSION_ID" --json 2>/dev/null | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const v=(JSON.parse(s).versions||[])[0]||{};if(v.version)console.log(v.version)}catch(e){}})" 2>/dev/null | tr -d '\r' | tail -n 1 || true)
  local_ver=$(node -p "require('./package.json').version" 2>/dev/null || echo 未知)
  if [ -n "$market" ]; then pf_ok "市场最新版本：$market（本地 package.json：$local_ver）"; else pf_fail "读取市场最新版本失败——发版前必须能读到"; fi

  echo "== 实机验证通道（可选，只在需要真 VS Code 验证时） =="
  local code_dir="${VSCODE_INSTALL_DIR:-C:/Users/Emon/AppData/Local/Programs/Microsoft VS Code}"
  if [ -e "$code_dir/new_Code.exe" ] || [ -e "$code_dir/updating_version" ]; then
    pf_warn "VS Code 安装目录有更新残留（new_Code.exe / updating_version）：更新器进程还在时，测试实例会启动即退出，先等更新完成"
  else
    pf_ok "VS Code 安装目录无更新残留"
  fi

  echo
  echo "自检结果：失败 $PF_FAIL 项，提醒 $PF_WARN 项"
  if [ "$PF_FAIL" -ne 0 ]; then echo "存在失败项，不宜开工无人值守流程" >&2; exit 1; fi
}

case "${1:-}" in
  start)     shift; cmd_start "$@" ;;
  commit)    shift; cmd_commit "$@" ;;
  pr)        shift; cmd_pr "$@" ;;
  merge)     cmd_merge ;;
  preflight) cmd_preflight ;;
  ""|-h|--help) usage ;;
  *) die "未知子命令: $1（见 -h）" ;;
esac
