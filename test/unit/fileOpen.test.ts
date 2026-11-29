/**
 * v0.40 提交详情双击去向单测（Issue #124）：
 * 新增（A / 复制新增 C）→ 打开文件本体；修改 / 类型变更 / 重命名 / 删除 → 差异编辑器。
 */
import { describe, expect, it } from 'vitest';
import { opensAsFile } from '../../src/ui/app/fileOpen';

describe('opensAsFile 双击去向', () => {
  it('A 新增、C 复制新增 → 打开文件本体', () => {
    expect(opensAsFile('A')).toBe(true);
    expect(opensAsFile('C')).toBe(true);
  });

  it('M 修改、T 类型变更、R 重命名、D 删除 → 差异编辑器（行为不变）', () => {
    for (const s of ['M', 'T', 'R', 'D'] as const) {
      expect(opensAsFile(s), `status=${s}`).toBe(false);
    }
  });
});
