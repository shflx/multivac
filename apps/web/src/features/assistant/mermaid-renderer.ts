import mermaidScript from 'mermaid/dist/mermaid.min.js?url';
import frameScript from './mermaid-frame.js?url&no-inline';
import type { MermaidImage } from './mermaid-types.js';

let frame: HTMLIFrameElement | undefined;
let queue: Promise<unknown> = Promise.resolve();

function createFrame() {
  const iframe = document.createElement('iframe');
  iframe.tabIndex = -1;
  iframe.setAttribute('aria-hidden', 'true');
  iframe.style.cssText = 'position:fixed; visibility:hidden; pointer-events:none; border:0';
  iframe.title = 'Mermaid 渲染器';
  iframe.setAttribute('sandbox', 'allow-scripts');
  const page = document.implementation.createHTMLDocument();
  const scripts = [mermaidScript, frameScript].map((script) => new URL(script, location.href));
  const policy = page.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content = `default-src 'none'; script-src ${scripts.map((script) => script.origin + script.pathname).join(' ')}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`;
  page.head.append(policy);
  for (const url of scripts) {
    const script = page.createElement('script');
    script.src = url.href;
    page.head.append(script);
  }
  iframe.srcdoc = `<!doctype html>${page.documentElement.outerHTML}`;
  return iframe;
}

function render(source: string, signal: AbortSignal): Promise<MermaidImage | null> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(null);
    const channel = new MessageChannel();
    const finish = (image: MermaidImage | null) => {
      clearTimeout(timeout);
      channel.port1.close();
      channel.port2.close();
      resolve(image);
    };
    const timeout = window.setTimeout(() => {
      frame?.remove();
      frame = undefined;
      finish(null);
    }, 10_000);
    channel.port1.onmessage = ({ data }: MessageEvent<MermaidImage | null>) => {
      finish(data?.src.startsWith('data:image/svg+xml,') ? data : null);
    };
    const send = () => {
      if (signal.aborted) finish(null);
      else frame?.contentWindow?.postMessage(source, '*', [channel.port2]);
    };
    if (frame) send();
    else {
      frame = createFrame();
      frame.addEventListener('load', send, { once: true });
      document.body.append(frame);
    }
  });
}

export function renderMermaid(source: string, signal: AbortSignal): Promise<MermaidImage | null> {
  // Mermaid 共享解析和布局状态。同一时间只渲染一张，跳过已离开视图的队列项。
  const next = queue.then(() => render(source, signal));
  queue = next.catch(() => null);
  return next;
}
