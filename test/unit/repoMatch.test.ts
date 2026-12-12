/**
 * 文件路径 → 仓库根映射与角标汇总（T2/T5）：Windows 大小写/分隔符、嵌套根取最长前缀。
 */
import { describe, expect, it } from 'vitest';
import { repoRootForPath, sumDirty } from '../../src/common/repoMatch';

describe('repoRootForPath', () => {
  it('匹配工作区内文件并兼容路径分隔符', () => {
    expect(repoRootForPath('C:/ws/a/src/x.ts', ['C:/ws/a'])).toBe('C:/ws/a');
    expect(repoRootForPath('C:\\ws\\a\\src\\x.ts', ['C:\\ws\\a\\'])).toBe('C:\\ws\\a\\');
  });

  it('Windows 盘符大小写不敏感', () => {
    expect(repoRootForPath('c:/ws/a/x.ts', ['C:/ws/a'])).toBe('C:/ws/a');
    expect(repoRootForPath('C:/WS/A/x.ts', ['C:/ws/a'])).toBe('C:/ws/a');
  });

  it('嵌套仓库取最长前缀', () => {
    expect(repoRootForPath('C:/ws/a/sub/x.ts', ['C:/ws/a', 'C:/ws/a/sub'])).toBe('C:/ws/a/sub');
  });

  it('不同盘符前缀不误判（C:/ws/a vs C:/ws/ab）', () => {
    expect(repoRootForPath('C:/ws/ab/x.ts', ['C:/ws/a'])).toBeUndefined();
  });

  it('非工作区路径返回 undefined', () => {
    expect(repoRootForPath('D:/other/x.ts', ['C:/ws/a'])).toBeUndefined();
  });
});

describe('sumDirty', () => {
  it('汇总未提交改动数，缺省按 0', () => {
    expect(sumDirty([{ dirty: 2 }, {}, { dirty: 3 }])).toBe(5);
    expect(sumDirty([])).toBe(0);
  });
});
