import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

/**
 * 真实 Pi 集成测试使用的本机脚本化模型：按顺序回放 OpenAI Chat Completions 的 SSE 流，
 * 不需要真实模型凭据。Pi SDK、SessionManager、SettingsManager 与内置工具全部真实运行。
 */

/**
 * 一步模型输出：工具调用或正文；thinking 给出时先以 reasoning_content 输出思考内容（Pi 记为 thinking）。
 * 工具调用的 id 缺省按请求序号生成；给出 id 时使用它（同一 id 再次出现，用来验证有副作用的调用重放时不重复执行）。
 */
export type ScriptedStep =
  | { toolCalls: Array<{ name: string; arguments: Record<string, unknown>; id?: string }>; thinking?: string }
  | { text: string; thinking?: string };

/** 模型收到的一次请求中与注入有关的部分：请求的模型与推理强度、声明的工具名、系统提示词，以及各条 user 消息的文本（按顺序）。 */
export interface ScriptedModelRequest {
  model: string;
  reasoningEffort: string | null;
  tools: string[];
  toolDescriptions: Record<string, string>;
  systemPrompt: string;
  userTexts: string[];
  imageUrls: string[];
}

/** 消息内容的文本：字符串原样，分段内容只取 text 段。 */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.flatMap((part: { type?: string; text?: string }) =>
    part?.type === 'text' && typeof part.text === 'string' ? [part.text] : []).join('\n');
}

/** 按顺序回放脚本的本机模型端点；记录每次请求中 Pi 回传的工具结果，以及请求声明的工具与系统提示词。 */
export async function startScriptedModel() {
  const steps: ScriptedStep[] = [];
  const toolResults: string[][] = [];
  const requests: ScriptedModelRequest[] = [];
  let calls = 0;
  let nextReply: { received: () => void; released: Promise<void> } | undefined;
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    request.on('end', async () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model: string;
        reasoning_effort?: string;
        messages: Array<{ role: string; content: unknown }>;
        tools?: Array<{ function?: { name?: string; description?: string } }>;
      };
      const system = body.messages.find((message) => message.role === 'system' || message.role === 'developer');
      requests.push({
        model: body.model, reasoningEffort: body.reasoning_effort ?? null,
        tools: (body.tools ?? []).flatMap((tool) => tool.function?.name ? [tool.function.name] : []),
        toolDescriptions: Object.fromEntries((body.tools ?? []).map(({ function: tool }) => [tool?.name, tool?.description])),
        systemPrompt: typeof system?.content === 'string' ? system.content : JSON.stringify(system?.content ?? ''),
        userTexts: body.messages.filter((message) => message.role === 'user').map((message) => contentText(message.content)),
        imageUrls: body.messages.flatMap(message => Array.isArray(message.content) ? message.content.flatMap(part => part?.type === 'image_url' && typeof part.image_url?.url === 'string' ? [part.image_url.url] : []) : []),
      });
      // 只取本轮新增的工具结果：最后一条非 tool 消息之后的 tool 消息。
      const trailing: string[] = [];
      for (let index = body.messages.length - 1; index >= 0 && body.messages[index]!.role === 'tool'; index -= 1) {
        const content = body.messages[index]!.content;
        trailing.unshift(typeof content === 'string' ? content : JSON.stringify(content));
      }
      toolResults.push(trailing);
      const step = steps.shift();
      const id = `chatcmpl-local-${calls += 1}`;
      const chunk = (delta: unknown, finishReason: string | null = null) =>
        ({ id, object: 'chat.completion.chunk', created: 0, model: 'scripted', choices: [{ index: 0, delta, finish_reason: finishReason }] });
      const thinking = step?.thinking ? [chunk({ role: 'assistant', reasoning_content: step.thinking })] : [];
      const frames = !step
        ? [chunk({ role: 'assistant', content: '脚本已用尽。' }), chunk({}, 'stop')]
        : 'text' in step
          ? [chunk({ role: 'assistant', content: step.text }), chunk({}, 'stop')]
          : [chunk({
              role: 'assistant',
              tool_calls: step.toolCalls.map((call, index) => ({
                index, id: call.id ?? `call-${calls}-${index}`, type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.arguments) },
              })),
            }), chunk({}, 'tool_calls')];
      const pause = nextReply;
      nextReply = undefined;
      if (pause) {
        const closed = Promise.withResolvers<void>();
        response.once('close', closed.resolve);
        pause.received();
        await Promise.race([pause.released, closed.promise]);
        response.off('close', closed.resolve);
        if (response.destroyed) return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const frame of [...thinking, ...frames]) response.write(`data: ${JSON.stringify(frame)}\n\n`);
      response.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 0, model: 'scripted', choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
      response.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    script: (...next: ScriptedStep[]) => { steps.push(...next); },
    pauseNextReply() {
      const received = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      nextReply = { received: received.resolve, released: released.promise };
      return { received: received.promise, release: released.resolve };
    },
    /** 最近一轮 prompt 中各次请求回传的工具结果，按请求顺序展开。 */
    takeToolResults: () => toolResults.splice(0).flat(),
    /** 取出目前收到的请求（声明的工具、系统提示词与 user 消息）。 */
    takeRequests: () => requests.splice(0),
    close: async () => {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}

/** 在 Pi agentDir 中登记脚本化模型（provider `local-scripted`、模型 `scripted`）与本地测试凭据。 */
export async function configureScriptedModel(agentDir: string, endpoint: string): Promise<void> {
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({
    providers: { 'local-scripted': { baseUrl: endpoint, api: 'openai-completions', models: [{ id: 'scripted' }] } },
  }));
  await writeFile(join(agentDir, 'auth.json'), JSON.stringify({
    'local-scripted': { type: 'api_key', key: 'local-test-only' },
  }), { mode: 0o600 });
}
