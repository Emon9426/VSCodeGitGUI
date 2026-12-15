import * as vscode from 'vscode';
import { beginStartup, setStartupSink } from './common/startupMark';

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

/** 激活入口（C3/CR-07）：先确保输出通道与 sink 就绪，再重置时钟并记录 activation 首行。 */
export function beginExtensionStartup(now = Date.now()): vscode.OutputChannel {
  const target = startupChannel();
  beginStartup(line => target.appendLine(line), now);
  return target;
}
