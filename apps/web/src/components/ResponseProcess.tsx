import { Sym } from '../ui/icons';
import type { ChatToolCall } from '../store/db';
import { processSteps, processTitle, type ProcessPhase } from '../utils/responseProcess';
import { displayToolResult, isShellTool, toolDisplay } from '../utils/toolTrace';
import ReasoningChain from './ReasoningChain';
import ReasoningMarkdown from './ReasoningMarkdown';
import { PendingReply, useExitHold } from './motion';
import './response-process.css';

const NO_CALLS: ChatToolCall[] = [];

/** 原来的思考链就是外壳；工具只是正文中穿插的轻量操作，不增加第二层折叠。 */
export default function ResponseProcess({
  reasoning = '', calls = NO_CALLS, streaming = false, phase, hint, waiting = false, since, elapsedMs,
}: {
  reasoning?: string;
  calls?: ChatToolCall[];
  streaming?: boolean;
  phase?: ProcessPhase;
  hint?: string;
  waiting?: boolean;
  since?: number;
  elapsedMs?: number;
}) {
  const title = processTitle({ streaming, phase, calls, hint, waiting });
  const steps = processSteps(reasoning, calls);
  const showWait = (streaming && phase !== 'answering') || waiting;
  // 首个 chunk 到达时等待态还要在原地淡出 200ms，正文从同一位置接上
  const heldWait = useExitHold(showWait, 200);
  if (!steps.length) {
    return heldWait ? <PendingReply label={title} exiting={!showWait} /> : null;
  }

  return (
    <ReasoningChain reasoning={reasoning} active={streaming} title={title}
      idleTitle={reasoning ? '思考过程' : '执行过程'} since={since}
      elapsedMs={calls.length ? undefined : elapsedMs} waiting={waiting} revision={calls}
      summary={calls.length > 0 ? (
        <span className="reasoning-chain__summary" aria-label={`${calls.length} 次工具调用`}>
          <Sym name="build" aria-hidden="true" />
          {calls.length}
        </span>
      ) : undefined}
    >
      {reasoning && calls.some((call) => call.reasoningOffset == null) && (
        <p className="response-process__note">早期记录未保存分析与工具的交错顺序</p>
      )}
      {steps.map((step) => {
        if (step.kind === 'reasoning') return <div key={step.key} className="response-process__text"><ReasoningMarkdown content={step.text} streaming={streaming} /></div>;
        const { call } = step;
        const { label, detail } = toolDisplay(call.name, call.detail);
        const shell = isShellTool(call.name);
        const result = displayToolResult(call.name, call.result);
        const pending = call.status === 'running';
        const needsUser = pending && (call.name === 'ask_user' || call.name === 'propose_folder_plan');
        const status = pending
          ? needsUser && waiting ? call.name === 'ask_user' ? '等待回答' : '等待确认'
            : streaming && (!phase || phase === 'tool') ? '进行中' : '未完成'
          : call.status === 'error' ? '失败' : '完成';
        return (
          <div key={step.key} className="response-process__tool" data-status={call.status} data-testid="tool-trace-item">
            <span className="response-process__tool-icon" aria-hidden="true">
              <Sym name={call.status === 'error' ? 'error' : shell ? 'terminal' : pending ? needsUser ? 'help' : 'more_horiz' : 'check'} />
            </span>
            <span className="response-process__action" title={detail}>
              {label}{detail ? ` · ${detail}` : ''}
            </span>
            {!pending && <span className="sr-only">{status}</span>}
            {pending && <span className="response-process__state">{status}</span>}
            {call.ms != null && <span className="response-process__duration">{call.ms < 1000 ? `${call.ms} ms` : `${(call.ms / 1000).toFixed(1)} s`}</span>}
            {result && (shell ? <pre className="response-process__shell">{result}</pre> : <span className="response-process__result">{result}</span>)}
          </div>
        );
      })}
    </ReasoningChain>
  );
}
