import * as vscode from 'vscode';
import { setStartupSink } from './common/startupMark';

let channel: vscode.OutputChannel | undefined;

/** GitBoard 输出通道：面板日志与 [startup] 阶段时间戳共用同一通道，由扩展 activate 注册生命周期。 */
export function startupChannel(): vscode.OutputChannel {
  if (!channel) {
    channel = vscode.window.createOutputChannel('GitBoard');
    const target = channel;
    setStartupSink(line => target.appendLine(line));
  }
  return channel;
}
