// 经典脚本在不透明来源的 iframe 中运行。它只接收父页面发来的图表定义。
(() => {
  window.mermaid?.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    htmlLabels: false,
    maxTextSize: 12_000,
    maxEdges: 100,
    flowchart: { useMaxWidth: false },
    sequence: { useMaxWidth: false },
  });

  window.addEventListener('message', async (event) => {
    const port = event.ports[0];
    if (event.source !== window.parent || !port || typeof event.data !== 'string') return;
    const source = event.data;
    try {
      // 配置只来自应用。图表内的配置指令会绕过布局和资源限制。
      if (/^\s*---\s*$/m.test(source) || source.includes('%%{')) {
        throw new Error('Unsupported diagram source');
      }
      const { svg } = await window.mermaid.render('message-diagram', source);
      if (svg.length > 512_000) throw new Error('Diagram output too large');
      // 用惰性模板恢复 SVG 的命名空间。Mermaid 的输出可能省略 xlink 声明。
      const template = document.createElement('template');
      template.innerHTML = svg;
      const diagram = template.content.firstElementChild;
      if (diagram?.namespaceURI !== 'http://www.w3.org/2000/svg' || diagram.localName !== 'svg') {
        throw new Error('Invalid diagram output');
      }
      for (const link of diagram.querySelectorAll('a')) {
        link.removeAttribute('href');
        link.removeAttributeNS('http://www.w3.org/1999/xlink', 'href');
      }
      const [,, width, height] = (diagram.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number);
      if (!width || !height || width <= 0 || height <= 0 || width > 16_384 || height > 16_384) {
        throw new Error('Invalid diagram dimensions');
      }
      const alt = diagram.querySelector('title')?.textContent?.trim() || 'Mermaid 图表';
      diagram.removeAttribute('style');
      diagram.setAttribute('width', String(Math.ceil(width)));
      diagram.setAttribute('height', String(Math.ceil(height)));
      const src = `data:image/svg+xml,${encodeURIComponent(new XMLSerializer().serializeToString(diagram))}`;
      port.postMessage({ src, width, height, alt });
    } catch {
      port.postMessage(null);
    } finally {
      // 解析失败时 Mermaid 可能留下临时节点，下一张图从空文档开始。
      document.body.replaceChildren();
      port.close();
    }
  });
})();
