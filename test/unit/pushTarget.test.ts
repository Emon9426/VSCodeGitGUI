/**
 * pushTarget 单元测试（Issue #14）：上游存在时显式推 HEAD:<上游分支名>
 * （本地名≠上游名不再静默推到远端同名分支），无上游/畸形上游返回 undefined。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { S, pushTarget, pushedOtherBranch } from '../../src/ui/state';

const setHeadUpstream = (upstream?: string): void => {
  S.state = {
    branches: [
      { name: 'master', fullName: 'refs/heads/master', sha: 'a'.repeat(40), upstream, isHead: true },
    ],
  } as typeof S.state;
};

afterEach(() => { S.state = undefined; });

describe('pushTarget（Issue #14）', () => {
  it('无 state / 无上游 → undefined', () => {
    S.state = undefined;
    expect(pushTarget()).toBeUndefined();
    setHeadUpstream(undefined);
    expect(pushTarget()).toBeUndefined();
  });

  it('上游 origin/main → HEAD:main（本地名 master≠main 不再推错）', () => {
    setHeadUpstream('origin/main');
    expect(pushTarget()).toEqual({ remote: 'origin', branch: 'HEAD:main' });
  });

  it('嵌套分支名 feat/x 整体保留（远端名不含斜杠，首个斜杠前是远端）', () => {
    setHeadUpstream('upstream/feat/x');
    expect(pushTarget()).toEqual({ remote: 'upstream', branch: 'HEAD:feat/x' });
  });

  it('上游同名常规场景 origin/master → HEAD:master', () => {
    setHeadUpstream('origin/master');
    expect(pushTarget()).toEqual({ remote: 'origin', branch: 'HEAD:master' });
  });

  it('畸形上游（无斜杠/空段）→ undefined（fail-safe 走建上游流程）', () => {
    setHeadUpstream('origin/');
    expect(pushTarget()).toBeUndefined();
    setHeadUpstream('/main');
    expect(pushTarget()).toBeUndefined();
  });
});

describe('pushTarget 非当前分支（Issue #115）', () => {
  const dev = { name: 'dev', fullName: 'refs/heads/dev', sha: 'b'.repeat(40), upstream: 'origin/release/1.x', isHead: false };

  afterEach(() => { S.state = undefined; });

  it('非当前分支 → refs/heads/<名>:<上游名>（源端写完整 ref：推送不依赖检出状态）', () => {
    expect(pushTarget(dev)).toEqual({ remote: 'origin', branch: 'refs/heads/dev:release/1.x' });
  });

  it('本地名≠上游名：目标端是上游分支名，不会被推成远端同名分支', () => {
    const local = { ...dev, name: 'feat/login', upstream: 'upstream/feature/login' };
    expect(pushTarget(local)).toEqual({ remote: 'upstream', branch: 'refs/heads/feat/login:feature/login' });
  });

  it('非当前分支无上游 / 畸形上游 → undefined（走 #14 建上游流程）', () => {
    expect(pushTarget({ ...dev, upstream: undefined })).toBeUndefined();
    expect(pushTarget({ ...dev, upstream: 'origin/' })).toBeUndefined();
  });

  it('缺省参数仍是当前分支：不受列表里其它分支影响，形态保持 HEAD:<上游名>（#14 不回归）', () => {
    S.state = {
      branches: [
        { name: 'main', fullName: 'refs/heads/main', sha: 'a'.repeat(40), upstream: 'origin/main', isHead: true },
        dev,
      ],
    } as typeof S.state;
    expect(pushTarget()).toEqual({ remote: 'origin', branch: 'HEAD:main' });
    // 显式传入的恰是当前分支 → 仍按当前分支形态
    expect(pushTarget(S.state.branches[0])).toEqual({ remote: 'origin', branch: 'HEAD:main' });
  });
});

describe('pushedOtherBranch（Issue #115：被拒分诊据此区分当前 / 非当前分支）', () => {
  it('非当前分支目标 → 该分支名', () => {
    expect(pushedOtherBranch('refs/heads/dev:dev')).toBe('dev');
    expect(pushedOtherBranch('refs/heads/feat/x:feat/x')).toBe('feat/x');
  });

  it('当前分支目标（HEAD:… / 纯分支名）、空值 → undefined', () => {
    expect(pushedOtherBranch('HEAD:main')).toBeUndefined();
    expect(pushedOtherBranch('main')).toBeUndefined();
    expect(pushedOtherBranch(undefined)).toBeUndefined();
    expect(pushedOtherBranch('')).toBeUndefined();
  });

  it('过不了白名单的目标（以 - 开头 / 空目标段）→ undefined', () => {
    expect(pushedOtherBranch('refs/heads/--all:--all')).toBeUndefined();
    expect(pushedOtherBranch('refs/heads/dev:')).toBeUndefined();
  });
});
