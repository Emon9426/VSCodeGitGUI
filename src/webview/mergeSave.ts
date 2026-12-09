/**
 * merge.save 的落盘语义（Issue #7 决议 #2）：webview 区分「部分落盘」与「完成合并」。
 * - stage=false：自动保存已解决块，只写回工作副本；未解决块仍以冲突标记留在文件里，必须保持 UU 冲突态；
 * - stage=true：完成合并时写回并 git add，冲突才真正解决。
 * 单独成模块以便单测：panel 依赖 vscode，无法在 vitest 中直接加载。
 */
export interface MergeSaveEffects {
  /** 原子写回工作副本（调用方提供 tmp + rename 实现） */
  writeAtomic(content: string): void;
  /** 暂存文件（git add） */
  stage(): void;
}

export function applyMergeSave(content: string, stage: boolean, fx: MergeSaveEffects): void {
  fx.writeAtomic(content);
  if (stage) fx.stage();
}
