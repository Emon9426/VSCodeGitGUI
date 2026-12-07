/**
 * 推送目标解析与白名单单元测试（Issue #115）：`op:push` 的 branch 三种合法形态全部可解析；
 * 以 - 开头（会被 git 当选项解析）、含空白 / 控制字符、目标段为空（`a:` = 删除远端分支）
 * 的输入一律拒绝；非当前分支的判定只认 `refs/heads/<名>` 源端。
 */
import { describe, expect, it } from 'vitest';
import { parsePushRef, pushedLocalBranch, safeRefPart } from '../../src/common/pushRef';

describe('parsePushRef（Issue #115）', () => {
  it('三种合法形态', () => {
    expect(parsePushRef('main')).toEqual({ src: 'main' });                                    // 无上游：远端建同名分支
    expect(parsePushRef('HEAD:main')).toEqual({ src: 'HEAD', dst: 'main' });                   // 当前分支推上游（#14）
    expect(parsePushRef('refs/heads/feat/x:feat/x')).toEqual({ src: 'refs/heads/feat/x', dst: 'feat/x' });   // 非当前分支
  });

  it('拒绝以 - 开头的段：名为 --all / --mirror 的分支会被 git 当选项解析', () => {
    expect(parsePushRef('--all')).toBeUndefined();
    expect(parsePushRef('--mirror')).toBeUndefined();
    expect(parsePushRef('refs/heads/--mirror:--mirror')).toBeUndefined();
    expect(parsePushRef('HEAD:-x')).toBeUndefined();
    expect(parsePushRef('-')).toBeUndefined();
  });

  it('拒绝以 + 开头的段：refspec 里的前导 + 是强制推送标记，强推只能走专门的 forceWithLease 开关', () => {
    expect(parsePushRef('+refs/heads/dev:dev')).toBeUndefined();
    expect(parsePushRef('HEAD:+main')).toBeUndefined();
    expect(parsePushRef('+main')).toBeUndefined();
    expect(safeRefPart('+x')).toBe(false);
  });

  it('拒绝空白 / 控制字符 / 空目标段（`a:` 在 git 里是删除远端分支）', () => {
    expect(parsePushRef('a b')).toBeUndefined();
    expect(parsePushRef('refs/heads/a b:a')).toBeUndefined();
    expect(parsePushRef('HEAD:a\tb')).toBeUndefined();
    expect(parsePushRef('a:')).toBeUndefined();
    expect(parsePushRef(':a')).toBeUndefined();
    expect(parsePushRef('a\u0000b')).toBeUndefined();
  });

  it('拒绝非字符串 / 空串 / 超长 / 只按首个冒号切分', () => {
    expect(parsePushRef(undefined)).toBeUndefined();
    expect(parsePushRef(123)).toBeUndefined();
    expect(parsePushRef('')).toBeUndefined();
    expect(parsePushRef('a'.repeat(201))).toBeUndefined();
    // 目标段里再出现冒号原样保留（git 自己会判为非法 refspec；不构成注入面）
    expect(parsePushRef('a:b:c')).toEqual({ src: 'a', dst: 'b:c' });
  });
});

describe('pushedLocalBranch（Issue #115）', () => {
  it('refs/heads/<名> 源端 → 该分支名；HEAD / 纯分支名 → undefined（当前分支）', () => {
    expect(pushedLocalBranch({ src: 'refs/heads/dev', dst: 'dev' })).toBe('dev');
    expect(pushedLocalBranch({ src: 'refs/heads/dev' })).toBe('dev');
    expect(pushedLocalBranch({ src: 'HEAD', dst: 'dev' })).toBeUndefined();
    expect(pushedLocalBranch({ src: 'dev' })).toBeUndefined();
    expect(pushedLocalBranch({ src: 'refs/remotes/origin/dev', dst: 'dev' })).toBeUndefined();
  });

  it('refs/heads/ 后为空 → undefined（不把空名当分支）', () => {
    expect(pushedLocalBranch({ src: 'refs/heads/' })).toBeUndefined();
  });
});

describe('safeRefPart（远端名与分支段同一白名单）', () => {
  it('常规名通过', () => {
    expect(safeRefPart('origin')).toBe(true);
    expect(safeRefPart('upstream-2')).toBe(true);
    expect(safeRefPart('refs/heads/feat/x')).toBe(true);
  });

  it('空 / 以 - 开头 / 空白 / 控制字符 / 超长 不通过', () => {
    expect(safeRefPart('')).toBe(false);
    expect(safeRefPart('--upload-pack=x')).toBe(false);
    expect(safeRefPart('a b')).toBe(false);
    expect(safeRefPart('a\nb')).toBe(false);
    expect(safeRefPart('a\u007fb')).toBe(false);
    expect(safeRefPart('a'.repeat(201))).toBe(false);
  });
});
