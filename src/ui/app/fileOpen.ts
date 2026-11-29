/**
 * 提交详情文件行的双击去向（v0.40，Issue #124）。纯函数、无 DOM 依赖，供单测。
 *
 * 新增文件（A，及复制新增 C）没有「修改前」可比——差异编辑器里左侧为空、右侧整篇新增，
 * 只想看内容时反而费劲：直接打开文件本体。其余状态保持差异编辑器（需要对比前后）；
 * 已删除文件无「文件」可开，差异左侧即被删内容。
 */
import type { FileStatus } from '../../common/models';

/** true = 双击直接打开文件本体；false = 打开差异编辑器 */
export function opensAsFile(status: FileStatus): boolean {
  return status === 'A' || status === 'C';
}
