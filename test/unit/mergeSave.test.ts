import { describe, expect, it } from 'vitest';
import { applyMergeSave } from '../../src/webview/mergeSave';

describe('merge.save 落盘语义（Issue #7 决议 #2）', () => {
  it('部分落盘（stage=false）只写回工作副本，不暂存——未解决块保持 UU 冲突态', () => {
    const calls: string[] = [];
    applyMergeSave('<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> x', false, {
      writeAtomic: c => calls.push('write:' + (c.includes('<<<<<<<') ? 'conflict' : 'clean')),
      stage: () => calls.push('stage'),
    });
    expect(calls).toEqual(['write:conflict']);
  });

  it('完成合并（stage=true）写回后暂存', () => {
    const calls: string[] = [];
    applyMergeSave('merged', true, {
      writeAtomic: () => calls.push('write'),
      stage: () => calls.push('stage'),
    });
    expect(calls).toEqual(['write', 'stage']);
  });
});
