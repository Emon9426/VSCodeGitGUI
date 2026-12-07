/**
 * 推送目标（`op:push` 的 branch 参数）解析与白名单（Issue #115）。纯函数，webview 与宿主共用。
 *
 * webview → 宿主的 `branch` 有三种形态：
 *   - `<本地分支名>`                    当前分支、尚无上游：`git push -u <remote> <名>`，远端建同名分支（#14）
 *   - `HEAD:<上游分支名>`               当前分支、已有上游：显式 refspec 推到上游分支（#14：本地名≠上游名不推错）
 *   - `refs/heads/<名>:<上游分支名>`    非当前分支（侧栏「推送此分支」，#115）：推送不依赖检出状态，
 *                                      而 HEAD 是符号引用、只能代表当前分支，所以源端写完整 ref
 *
 * 宿主入口按白名单校验后再交给 execFile 参数数组（纵深防御）：refspec 两段都不得以 `-` 开头
 * （否则 git 会把它当选项解析——名为 `--all` / `--mirror` 的本地分支是合法分支名）、不得以 `+` 开头
 * （refspec 里的强推标记，强推只能走 forceWithLease 开关）、不得含空白与控制字符、目标段不得为空
 * （`a:` 在 git 里是删除远端分支）。
 */

export interface PushRef {
  /** 源端：本地分支名 / HEAD / refs/heads/<名> */
  src: string;
  /** 目标端：远端分支名；缺省 = 远端同名分支（仅「无上游建分支」时） */
  dst?: string;
}

const LOCAL_PREFIX = 'refs/heads/';

/** 分支名 / 远端名的安全形态：非空、不以 - 或 + 开头、无空白与控制字符、长度有界。
 *  `-` 开头会被 git 当选项解析（名为 --all / --mirror 的本地分支是合法分支名）；
 *  `+` 开头在 refspec 里是强制推送（`+refs/heads/x:x`），强推只能走专门的 forceWithLease 开关 */
export function safeRefPart(s: string): boolean {
  return !!s && s.length <= 200 && !s.startsWith('-') && !s.startsWith('+') && !/[\s\x00-\x1f\x7f]/.test(s);
}

/** 解析 `op:push` 的 branch；任何一段不合法都返回 undefined（调用方拒绝执行） */
export function parsePushRef(v: unknown): PushRef | undefined {
  if (typeof v !== 'string' || !v) return undefined;
  const i = v.indexOf(':');
  const src = i < 0 ? v : v.slice(0, i);
  const dst = i < 0 ? undefined : v.slice(i + 1);
  if (!safeRefPart(src)) return undefined;
  if (dst !== undefined && !safeRefPart(dst)) return undefined;   // 含空目标段（`a:` = 删除远端分支）
  return dst === undefined ? { src } : { src, dst };
}

/** 被推送的是否非当前分支：`refs/heads/<名>:…` → 该本地分支名；其余（`HEAD:…` / 纯分支名）→ undefined */
export function pushedLocalBranch(ref: PushRef): string | undefined {
  return ref.src.startsWith(LOCAL_PREFIX) ? (ref.src.slice(LOCAL_PREFIX.length) || undefined) : undefined;
}
