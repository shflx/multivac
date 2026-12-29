import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { escapeFromManagement, expandTaskDetail, expectTurnSettled, fakeApiRoot, openPanel, resetE2eState } from './test-state.js';

async function publish(request: APIRequestContext, delta: string, completed = false, messageId = 'assistant:markdown', sessionId?: string) {
  const response = await request.post(`${fakeApiRoot}/api/__e2e/assistant/events/body`, {
    data: { messageId, delta, completed, sessionId },
  });
  expect(response.ok()).toBe(true);
}

function markdownRow(page: Page) {
  return page.locator('.chat-row.assistant').filter({ has: page.locator('.markdown-body h1', { hasText: 'Markdown 验证' }) });
}

const richMarkdown = `# Markdown 验证

第一段 **粗体** *斜体* ~~删除~~ 与 \`inline()\`。

第二段。

> 引用正文

- 无序一
- 无序二

1. 有序一
2. 有序二

- [x] 已完成
- [ ] 待处理

[安全链接](https://example.com/path) 与 <https://example.com/auto>

---

| 项目 | 数量 |
| :--- | ---: |
| Alpha | 2 |

\`\`\`javascript
const answer = 42;
console.log(answer);

\`\`\`
`;

test.beforeEach(async ({ request }) => {
  await resetE2eState(request);
  const current = await (await request.get(`${fakeApiRoot}/api/assistant/page-state`)).json();
  expect((await request.put(`${fakeApiRoot}/api/assistant/page-state`, {
    data: { draft: '', anchorEntryId: null, anchorOffsetPx: 0, revision: current.revision },
  })).ok()).toBe(true);
});

test('历史 Markdown 元素、安全链接和只读任务展示，刷新不改变原文', async ({ page, request }) => {
  await publish(request, richMarkdown, true);
  await page.goto('/');
  const row = markdownRow(page);
  await expect(row).toHaveCount(1);
  await expect(row.locator('strong')).toHaveText('粗体');
  await expect(row.locator('em')).toHaveText('斜体');
  await expect(row.locator('del')).toHaveText('删除');
  await expect(row.locator('blockquote')).toContainText('引用正文');
  await expect(row.locator('ul')).toHaveCount(2);
  await expect(row.locator('ol li')).toHaveCount(2);
  await expect(row.locator('hr')).toHaveCount(1);
  await expect(row.locator('p code')).toHaveText('inline()');
  await expect(row.locator('th')).toHaveCount(2);
  await expect(row.locator('td').last()).toHaveAttribute('style', 'text-align: right;');
  const tasks = row.getByRole('checkbox');
  await expect(tasks).toHaveCount(2);
  await expect(tasks.nth(0)).toBeChecked();
  await expect(tasks.nth(0)).toBeDisabled();
  await expect(tasks.nth(1)).not.toBeChecked();
  await expect(tasks.nth(1)).toBeDisabled();
  await expect(row.getByRole('link', { name: '安全链接', exact: true })).toHaveAttribute('target', '_blank');
  await expect(row.getByRole('link', { name: '安全链接', exact: true })).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(row.locator('.markdown-code-toolbar')).toContainText('javascript');
  await expect(row.locator('code .hljs-keyword')).toHaveText('const');
  const snapshot = await (await request.get(`${fakeApiRoot}/api/assistant/session`)).json();
  expect(snapshot.messages.find((message: { text: string }) => message.text === richMarkdown)).toBeTruthy();
  await page.reload();
  await expect(markdownRow(page)).toHaveCount(1);
});

test('raw HTML、危险协议和远程图片均不执行或加载，图片提供可访问安全链接', async ({ page, request }) => {
  const imageRequests: string[] = [];
  page.on('request', (event) => {
    if (event.url().includes('example.com')) imageRequests.push(event.url());
  });
  await publish(request, `# Markdown 验证

<script>window.__markdownExecuted = true</script>
<img src="https://example.com/raw.png" onerror="window.__markdownExecuted=true">
<iframe src="https://example.com/frame"></iframe>

[脚本](javascript:alert%281%29) [数据](data:text/html,test) [文件](file:///tmp/test) [VB](vbscript:msgbox%281%29)
[实体混淆](jav&#x61;script:alert%281%29) [控制混淆](java&#x09;script:alert%281%29)

![图像说明](https://example.com/image.png) ![不安全图片](javascript:alert%281%29)

[站内](/safe) [邮件](mailto:test@example.com)
`, true);
  await page.goto('/');
  const row = markdownRow(page);
  await expect(row.locator('script, img, iframe')).toHaveCount(0);
  await expect(row.getByRole('link')).toHaveCount(2);
  await expect(row.getByRole('link', { name: '图像说明' })).toHaveAttribute('href', 'https://example.com/image.png');
  await expect(row.getByRole('link', { name: '图像说明' })).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(row.getByRole('link', { name: '邮件', exact: true })).toHaveAttribute('href', 'mailto:test@example.com');
  // 危险链接和缺少冻结来源的站内路径都保留为可读文本。
  for (const label of ['脚本', '数据', '文件', 'VB', '实体混淆', '控制混淆', '不安全图片', '站内']) {
    await expect(row.getByText(label, { exact: true })).toBeVisible();
  }
  expect(await page.evaluate(() => '__markdownExecuted' in window)).toBe(false);
  expect(imageRequests).toEqual([]);
});

// 复制反馈只保留 1.5 秒，读取状态时让页面计时与测试进程的调度解耦。
async function pauseCopyFeedbackClock(page: Page) {
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
}

test('退引用/列表容器、长围栏及混合行结束符复制精确，EOF 不补换行', async ({ page, request }) => {
  await page.clock.install();
  const examples = [
    { markdown: '> ```js\n> x\noutside', code: 'x\n' },
    { markdown: '- item\n\n  ```js\n  x\noutside', code: 'x\n' },
    { markdown: '> ```js\r\n> x\r\noutside', code: 'x\r\n' },
    { markdown: '- item\r\n\r\n  ~~~~~~js\n  x\r\n  y\noutside', code: 'x\r\ny\n' },
    { markdown: '> ``````js\r\n> a\n> b\r\noutside', code: 'a\nb\r\n' },
    { markdown: '``````js\nx\n```\ny\n``````\noutside', code: 'x\n```\ny\n' },
    { markdown: '> ```js\n> \noutside', code: '\n' },
    { markdown: '```js\n```\noutside', code: '' },
    { markdown: '> ```js\n> x', code: 'x' },
  ];
  await page.addInitScript(() => {
    const values: string[] = [];
    Object.assign(window, { __markdownCopiedValues: values });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (value: string) => { values.push(value); },
    } });
  });
  await publish(request, '# Markdown 验证\n\n' + examples.map((example) => example.markdown).join('\n\n'), true);
  await page.goto('/');
  const blocks = markdownRow(page).locator('.markdown-code-block');
  await expect(blocks).toHaveCount(examples.length);
  await pauseCopyFeedbackClock(page);
  for (let index = 0; index < examples.length; index += 1) {
    await blocks.nth(index).getByRole('button', { name: '复制代码' }).click();
    await expect(blocks.nth(index).getByRole('status')).toHaveText('已复制');
  }
  expect(await page.evaluate(() => (window as typeof window & { __markdownCopiedValues: string[] }).__markdownCopiedValues))
    .toEqual(examples.map((example) => example.code));
});

test('多消息同名脚注隔离，引用/回跳当前页导航且保留锚点和可访问关系', async ({ page, request, context }) => {
  for (const name of ['甲', '乙']) {
    await publish(request, `# 脚注${name}\n\n首处[^same] 再次[^same]\n\n[片段](#local) ![片段图片](#local)\n\n${'正文段落。\n\n'.repeat(45)}[^same]: ${name}的脚注 [外部](https://example.com/)`,
      true, `assistant:footnote:${name}`);
  }
  await page.goto('/');
  for (const name of ['甲', '乙']) {
    const body = page.locator('.markdown-body').filter({ has: page.getByRole('heading', { name: `脚注${name}`, exact: true }) });
    const references = body.locator('a[data-footnote-ref]');
    const backlinks = body.locator('a[data-footnote-backref]');
    await expect(references).toHaveCount(2);
    await expect(backlinks).toHaveCount(2);
    for (const label of ['片段', '片段图片']) {
      const link = body.getByRole('link', { name: label, exact: true });
      await expect(link).toHaveAttribute('href', '#local');
      expect(await link.getAttribute('target')).toBeNull();
    }
    for (let index = 0; index < 2; index += 1) {
      const reference = references.nth(index);
      const backlink = backlinks.nth(index);
      const target = (await reference.getAttribute('href'))!.slice(1);
      const referenceId = (await reference.getAttribute('id'))!;
      const label = (await reference.getAttribute('aria-describedby'))!;
      expect(target).toBeTruthy();
      expect(referenceId).toBeTruthy();
      expect(label).toBeTruthy();
      await expect(body.locator(`[id="${target}"]`)).toHaveCount(1);
      await expect(body.locator(`[id="${label}"]`)).toHaveText('Footnotes');
      await expect(backlink).toHaveAttribute('href', `#${referenceId}`);
      expect(await backlink.getAttribute('aria-label')).toBeTruthy();
      expect(await reference.getAttribute('target')).toBeNull();
      expect(await backlink.getAttribute('target')).toBeNull();
      await reference.click();
      await expect.poll(() => page.evaluate(() => window.location.hash)).toBe(`#${target}`);
      await expect(body.locator(`[id="${target}"]`)).toBeInViewport();
      await backlink.click();
      await expect.poll(() => page.evaluate(() => window.location.hash)).toBe(`#${referenceId}`);
      await expect(reference).toBeInViewport();
    }
    await expect(body.getByRole('link', { name: '外部', exact: true })).toHaveAttribute('target', '_blank');
  }
  const ids = await page.locator('.markdown-body [id]').evaluateAll((nodes) => nodes.map((node) => node.id));
  expect(new Set(ids).size).toBe(ids.length);
  expect(context.pages()).toHaveLength(1);
});

test('脚注前缀在累计流式、工作面隐藏和历史校准后保持稳定', async ({ page, request }) => {
  await page.goto('/');
  const text = '# Markdown 验证\n\n正文[^same]\n\n[^same]: 同名脚注';
  await publish(request, text, false, 'assistant:footnote:stable');
  const body = markdownRow(page).locator('.markdown-body');
  const reference = body.locator('a[data-footnote-ref]');
  await expect(reference).toHaveCount(1);
  const before = await reference.evaluate((node) => ({
    id: node.id, href: node.getAttribute('href'), label: node.getAttribute('aria-describedby'),
  }));
  await publish(request, '\n\n**累计新段落**', false, 'assistant:footnote:stable');
  await expect(body.locator('strong')).toHaveText('累计新段落');
  await page.getByRole('button', { name: '当前会话模型' }).click();
  await page.getByRole('button', { name: '管理模型配置' }).click();
  await publish(request, `${text}\n\n**最终段落**`, true, 'assistant:footnote:stable');
  await expect(body.locator('strong')).toHaveText('最终段落');
  expect(await reference.evaluate((node) => ({
    id: node.id, href: node.getAttribute('href'), label: node.getAttribute('aria-describedby'),
  }))).toEqual(before);
  await escapeFromManagement(page);
  await reference.click();
  await expect.poll(() => page.evaluate(() => window.location.hash)).toBe(before.href);
  const backlink = body.locator('a[data-footnote-backref]');
  await backlink.click();
  await expect.poll(() => page.evaluate(() => window.location.hash)).toBe(`#${before.id}`);
  await page.reload();
  await expect(reference).toHaveCount(1);
  expect(await reference.getAttribute('id')).toBe(before.id);
});

test('复制保留原文换行，失败可重试，成功提示自动消失且再次复制重新计时', async ({ page, request }) => {
  await page.clock.install();
  await page.addInitScript(() => {
    const state = { fail: true, values: [] as string[] };
    Object.assign(window, { __markdownClipboard: state });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (value: string) => {
        state.values.push(value);
        if (state.fail) throw new Error('denied');
      },
    } });
  });
  const code = 'const value = "<div>&";\r\n  console.log(value);\r\n\r\n';
  await publish(request, `# Markdown 验证\r\n\r\n\`\`\`js\r\n${code}\`\`\``, true);
  await page.goto('/');
  const toolbar = markdownRow(page).locator('.markdown-code-toolbar');
  const copy = toolbar.getByRole('button', { name: '复制代码' });
  const feedback = toolbar.getByRole('status');
  await expect(copy).toHaveAccessibleName('复制代码');
  await pauseCopyFeedbackClock(page);
  await copy.click();
  await expect(feedback).toHaveText('复制失败，请重试');
  await page.evaluate(() => {
    (window as typeof window & { __markdownClipboard: { fail: boolean } }).__markdownClipboard.fail = false;
  });
  await copy.click();
  await expect(feedback).toHaveText('已复制');
  await page.clock.runFor(850);
  await copy.click();
  await page.clock.runFor(850);
  await expect(feedback).toHaveText('已复制');
  await page.clock.runFor(650);
  await expect(feedback).toBeEmpty();
  expect(await page.evaluate(() => (window as typeof window & { __markdownClipboard: { values: string[] } }).__markdownClipboard.values))
    .toEqual([code, code, code]);
});

for (const width of [320, 390, 1440]) {
  test(`${width}px 超长未知语言省略，复制成功失败反馈完整且图标尺寸稳定`, async ({ page, request }, testInfo) => {
    await page.clock.install();
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(() => {
      const state = { fail: false, values: [] as string[] };
      Object.assign(window, { __markdownClipboard: state });
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        writeText: async (value: string) => {
          state.values.push(value);
          if (state.fail) throw new Error('denied');
        },
      } });
    });
    const language = `unknown-language-${'long'.repeat(16)}`;
    const code = 'const value = 42;\n';
    await publish(request, `# Markdown 验证\n\n\`\`\`${language}\n${code}\`\`\``, true);
    await page.goto('/');
    const toolbar = markdownRow(page).locator('.markdown-code-toolbar');
    const label = toolbar.locator('span').first();
    const copy = toolbar.getByRole('button', { name: '复制代码' });
    await expect(label).toHaveAttribute('title', language);
    await expect(label).toHaveText(language);
    expect(await label.evaluate((node) => getComputedStyle(node).textOverflow)).toBe('ellipsis');
    if (width <= 390) expect(await label.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeGreaterThan(0);
    const before = await copy.evaluate((node) => {
      const button = node.getBoundingClientRect();
      const toolbar = node.closest('.markdown-code-toolbar')!.getBoundingClientRect();
      return { top: button.top - toolbar.top, right: toolbar.right - button.right };
    });

    await pauseCopyFeedbackClock(page);
    for (const fail of [false, true]) {
      await page.evaluate((value) => {
        (window as typeof window & { __markdownClipboard: { fail: boolean } }).__markdownClipboard.fail = value;
      }, fail);
      await copy.click();
      await expect(toolbar.getByRole('status')).toHaveText(fail ? '复制失败，请重试' : '已复制');
      const layout = await toolbar.evaluate((node) => {
        const bar = node.getBoundingClientRect();
        const label = node.querySelector('span')!.getBoundingClientRect();
        const feedback = node.querySelector('.markdown-copy-feedback')!;
        const status = feedback.getBoundingClientRect();
        const button = node.querySelector('button')!.getBoundingClientRect();
        const icon = node.querySelector('button svg')!.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(feedback);
        const text = [...range.getClientRects()].filter((rect) => rect.width > 0);
        return {
          height: bar.height, feedbackHeight: status.height, feedbackWidth: status.width,
          lines: text.length, textWidth: Math.max(...text.map((rect) => rect.width)),
          feedbackBelowLabel: status.top - label.bottom,
          overlap: Math.max(0, Math.min(label.right, status.right) - Math.max(label.left, status.left)) *
            Math.max(0, Math.min(label.bottom, status.bottom) - Math.max(label.top, status.top)),
          buttonWidth: button.width, buttonHeight: button.height, iconWidth: icon.width, iconHeight: icon.height,
          top: button.top - bar.top, right: bar.right - button.right,
          toolbarOverflow: node.scrollWidth - node.clientWidth,
          pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
        };
      });
      expect(layout.lines).toBe(1);
      expect(layout.feedbackWidth).toBeGreaterThanOrEqual(layout.textWidth);
      expect(layout.feedbackHeight).toBeLessThanOrEqual(23);
      expect(layout.height).toBeLessThanOrEqual(64);
      expect(layout.overlap).toBe(0);
      if (width <= 390) expect(layout.feedbackBelowLabel).toBeGreaterThanOrEqual(0);
      expect(layout.buttonWidth).toBe(28);
      expect(layout.buttonHeight).toBe(28);
      expect(layout.iconWidth).toBe(15);
      expect(layout.iconHeight).toBe(15);
      expect(layout.top).toBeCloseTo(before.top, 1);
      expect(layout.right).toBeCloseTo(before.right, 1);
      expect(layout.toolbarOverflow).toBeLessThanOrEqual(0);
      expect(layout.pageOverflow).toBeLessThanOrEqual(0);
      expect(layout.bodyOverflow).toBeLessThanOrEqual(0);
      await page.screenshot({ path: testInfo.outputPath(`long-language-${width}-${fail ? 'failure' : 'success'}.png`), fullPage: true });
    }
    expect(await page.evaluate(() => (window as typeof window & { __markdownClipboard: { values: string[] } }).__markdownClipboard.values))
      .toEqual([code, code]);
  });
}

test('未闭合、缩进、嵌套、未知语言和空代码复制不补造换行，Clipboard 缺失可重试', async ({ page, request }) => {
  await page.clock.install();
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
  });
  const examples = [
    { markdown: '```\nplain text\n\n```', code: 'plain text\n\n' },
    { markdown: '~~~unknown\none\n~~~', code: 'one\n' },
    { markdown: '```js\n```', code: '' },
    { markdown: '    indented\n    second\n', code: 'indented\nsecond\n' },
    { markdown: '> ```js\n> const nested = 1;\n> ```', code: 'const nested = 1;\n' },
    { markdown: '- item\n\n  ```js\n  const nested = 2;\n  ```', code: 'const nested = 2;\n' },
    { markdown: '```js\nconst partial = 1;', code: 'const partial = 1;' },
  ];
  await publish(request, '# Markdown 验证\n\n' + examples.map((example) => example.markdown).join('\n\n'), true);
  await page.goto('/');
  const row = markdownRow(page);
  const blocks = row.locator('.markdown-code-block');
  await expect(blocks).toHaveCount(examples.length);
  await pauseCopyFeedbackClock(page);
  await blocks.first().getByRole('button', { name: '复制代码' }).click();
  await expect(blocks.first().getByRole('status')).toHaveText('复制失败，请重试');
  await page.evaluate(() => {
    const values: string[] = [];
    Object.assign(window, { __markdownCopiedValues: values });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (value: string) => { values.push(value); },
    } });
  });
  for (let index = 0; index < examples.length; index += 1) {
    await blocks.nth(index).getByRole('button', { name: '复制代码' }).click();
    await expect(blocks.nth(index).getByRole('status')).toHaveText('已复制');
  }
  expect(await page.evaluate(() => (window as typeof window & { __markdownCopiedValues: string[] }).__markdownCopiedValues))
    .toEqual(examples.map((example) => example.code));
});

test('用户保留纯文本换行，累计流式未闭合代码与格式安全渲染并由历史校准', async ({ page, request, context }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/');
  const draft = page.getByLabel('Multivac 草稿');
  const userText = '# 用户不是标题\n**不是粗体**\n第三行';
  await draft.fill(userText);
  await page.getByLabel('发送消息').click();
  const user = page.locator('.chat-row.user').filter({ hasText: '用户不是标题' });
  await expect(user.locator('p')).toHaveText(userText);
  await expect(user.locator('h1, strong')).toHaveCount(0);
  await expect(user.locator('p')).toHaveCSS('white-space', 'pre-wrap');
  await expectTurnSettled(page);
  const partial = '# Markdown 验证\n\n**尚未闭合\n\n```javascript\nconst value = "';
  await publish(request, partial);
  let row = markdownRow(page);
  await expect(row.locator('pre')).toContainText('const value = "');
  await expect(row.locator('strong')).toHaveCount(0);
  await page.reload();
  row = markdownRow(page);
  await expect(row.locator('pre')).toContainText('const value = "');
  await publish(request, 'hello";\n```\n\n[未闭合链接](https://example.com/');
  await expect(row.locator('pre')).toContainText('const value = "hello";');
  await context.setOffline(true);
  const final = '# Markdown 验证\n\n**已闭合**\n\n```javascript\nconst value = "hello";\n```';
  await publish(request, final, true);
  await context.setOffline(false);
  await expect(markdownRow(page).locator('strong')).toHaveText('已闭合');
  await expect(markdownRow(page)).toHaveCount(1);
  await page.reload();
  await expect(markdownRow(page)).toHaveCount(1);
  await expect(markdownRow(page).locator('strong')).toHaveText('已闭合');
  expect(errors).toEqual([]);
});

test('1440px 两列表格保留哈希整行，长说明换行且单元格顶部对齐', async ({ page, request }, testInfo) => {
  const description = '修正助手消息中的表格布局，让提交说明可以按正常断点换行，并在窄窗口中提示还有更多列。'.repeat(3);
  await publish(request, `# Markdown 验证\n\n| 提交记录 | |\n| --- | --- |\n| \`4acb9883\` feat(web) | ${description} |`, true);
  await page.goto('/');
  const table = markdownRow(page).getByRole('region', { name: '表格', exact: true });
  await expect(table).toBeVisible();
  const layout = await table.evaluate((node) => {
    const [commit, summary] = node.querySelectorAll('td');
    if (!commit || !summary) throw new Error('提交记录与说明应分别渲染为两个单元格');
    const descriptionRange = document.createRange();
    descriptionRange.selectNodeContents(summary);
    const hash = commit.querySelector('code')!;
    const hashRange = document.createRange();
    hashRange.selectNodeContents(hash);
    const commitStyle = getComputedStyle(commit);
    const commitContentWidth = commit.clientWidth - parseFloat(commitStyle.paddingLeft) - parseFloat(commitStyle.paddingRight);
    return {
      commitWidthInEm: commitContentWidth / parseFloat(commitStyle.fontSize),
      hashLines: hashRange.getClientRects().length,
      hashOverflow: hash.scrollWidth - hash.clientWidth,
      descriptionLines: descriptionRange.getClientRects().length,
      descriptionWidthInEm: summary.getBoundingClientRect().width / parseFloat(getComputedStyle(summary).fontSize),
      overflow: node.scrollWidth - node.clientWidth,
      alignments: Array.from(node.querySelectorAll('th, td'), (cell) => getComputedStyle(cell).verticalAlign),
    };
  });
  expect(layout.commitWidthInEm).toBeGreaterThanOrEqual(4);
  expect(layout.hashLines).toBe(1);
  expect(layout.hashOverflow).toBe(0);
  expect(layout.descriptionLines).toBeGreaterThan(1);
  expect(layout.descriptionWidthInEm).toBeLessThanOrEqual(32);
  expect(layout.overflow).toBe(0);
  expect(layout.alignments).toEqual(['top', 'top', 'top', 'top']);
  await expect(markdownRow(page).locator('.markdown-table-fade')).toHaveCount(0);
  await table.screenshot({ path: testInfo.outputPath('markdown-two-columns.png') });
});

for (const width of [1440, 390, 320]) {
  test(`${width}px 宽表格和代码局部横滚，长链接折行且不撑破页面`, async ({ page, request }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const link = `https://example.com/${'long-path-'.repeat(35)}`;
    const headers = Array.from({ length: 12 }, (_, index) => `列${index}长标题`);
    await publish(request, `# Markdown 验证\n\n<${link}>\n\n| ${headers.join(' | ')} |\n| ${headers.map(() => '---').join(' | ')} |\n| ${headers.map(() => '宽内容').join(' | ')} |\n\n\`\`\`unknown-language\n${'unbroken_code_'.repeat(60)}\n\`\`\``, true);
    await page.goto('/');
    const row = markdownRow(page);
    await expect(row.locator('table')).toBeVisible();
    const sizes = await row.evaluate((node) => {
      const pre = node.querySelector('pre')!;
      const table = node.querySelector('.markdown-table-scroll')!;
      return {
        pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
        codeOverflow: pre.scrollWidth - pre.clientWidth,
        tableOverflow: table.scrollWidth - table.clientWidth,
        rowWidth: node.getBoundingClientRect().width,
        codeWidth: pre.getBoundingClientRect().width,
      };
    });
    expect(sizes.pageOverflow).toBeLessThanOrEqual(0);
    expect(sizes.bodyOverflow).toBeLessThanOrEqual(0);
    expect(sizes.codeOverflow).toBeGreaterThan(0);
    expect(sizes.tableOverflow).toBeGreaterThan(0);
    expect(sizes.codeWidth).toBeLessThanOrEqual(sizes.rowWidth);
    const table = row.getByRole('region', { name: '表格', exact: true });
    const fade = row.locator('.markdown-table-fade');
    await expect(fade).toBeVisible();
    for (const area of [row.locator('pre'), table]) {
      expect(await area.evaluate((node) => { node.scrollLeft = 100; return node.scrollLeft; })).toBeGreaterThan(0);
    }
    await expect(fade).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`markdown-${width}.png`), fullPage: true });

    if (width === 390) {
      await table.evaluate((node) => { node.scrollLeft = 0; });
      await table.focus();
      await expect(table).toBeFocused();
      await expect.poll(async () => {
        await page.keyboard.press('ArrowRight');
        return table.evaluate((node) => node.scrollWidth - node.clientWidth - node.scrollLeft);
      }, { intervals: [100], timeout: 8_000 }).toBeLessThanOrEqual(1);
    } else {
      await table.evaluate((node) => { node.scrollLeft = node.scrollWidth; });
    }
    await expect(fade).toHaveCount(0);
    await table.evaluate((node) => { node.scrollLeft = 0; });
    await expect(fade).toBeVisible();
  });
}

test('Markdown 高度变化保持底部跟随、上翻暂停和工作面隐藏后恢复', async ({ page, request }) => {
  await page.goto('/');
  const scroll = page.locator('.message-scroll > .scroll-area-viewport');
  await expect(page.locator('[data-entry-id="entry-072"]')).toBeVisible();
  await scroll.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    element.dispatchEvent(new Event('scroll'));
  });
  const initial = '# Markdown 验证\n\n' + '- 列表内容\n'.repeat(80);
  await publish(request, initial);
  await expect(markdownRow(page)).toHaveCount(1);
  await expect.poll(() => scroll.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop))
    .toBeLessThanOrEqual(2);
  await publish(request, '\n```js\n' + 'const value = 1;\n'.repeat(30));
  await expect(markdownRow(page).locator('pre')).toBeVisible();
  await expect.poll(() => scroll.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop))
    .toBeLessThanOrEqual(2);
  await scroll.hover();
  await page.mouse.wheel(0, -450);
  await expect.poll(() => scroll.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop))
    .toBeGreaterThan(100);
  const readingTop = await scroll.evaluate((element) => element.scrollTop);
  await publish(request, 'console.log(value);\n```\n');
  await expect(markdownRow(page).locator('pre')).toContainText('console.log(value);');
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeCloseTo(readingTop, 0);
  await page.getByRole('button', { name: '当前会话模型' }).click();
  await page.getByRole('button', { name: '管理模型配置' }).click();
  await expect(scroll).toBeHidden();
  await publish(request, '\n**隐藏期间完成**');
  await expect(markdownRow(page).locator('strong')).toHaveText('隐藏期间完成');
  await escapeFromManagement(page);
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeCloseTo(readingTop, 0);
  await expect(markdownRow(page)).toHaveCount(1);
});

const mermaidFence = (source: string) => `\`\`\`mermaid\n${source}\`\`\``;
const namedFlow = (title: string) => `flowchart LR\naccTitle: ${title}\nA[开始] --> B[结束]\n`;
const mermaidAsset = /\/(?:mermaid-bundle-[^/]+|mermaid\.min)\.js(?:\?.*)?$/;

async function expectDiagram(scope: Locator, name: string) {
  const image = scope.getByRole('img', { name, exact: true });
  await expect(image).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(0);
  return image;
}

test('Mermaid 在回复完成后渲染，宽图局部横滚，源码复制和刷新恢复', async ({ page, request }) => {
  await page.clock.install();
  await page.setViewportSize({ width: 390, height: 900 });
  await page.addInitScript(() => {
    const values: string[] = [];
    Object.assign(window, { __markdownCopiedValues: values });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (value: string) => { values.push(value); },
    } });
  });
  const engineRequests: string[] = [];
  page.on('request', (event) => { if (mermaidAsset.test(event.url())) engineRequests.push(event.url()); });
  await page.goto('/');
  const source = 'flowchart LR\r\naccTitle: 宽流程图\r\nA[Start of a deliberately wide flow] --> B[Middle of the process] --> C[Another important step] --> D[End of the process]\r\n';
  const sequence = 'sequenceDiagram\naccTitle: 会话时序\nAlice->>Bob: 收到确认了吗？\nBob-->>Alice: 已确认\n';
  const head = '# Markdown 验证\n\n';
  await publish(request, `${head}\`\`\`mermaid\n${source}`);
  const row = markdownRow(page);
  await expect(row.getByLabel('mermaid代码')).toContainText('flowchart LR');
  await publish(request, '```\n\n**围栏已闭合**');
  await expect(row.getByText('围栏已闭合')).toBeVisible();
  await expect(row.getByLabel('mermaid代码')).toBeVisible();
  expect(engineRequests).toEqual([]);

  const js = 'const answer = 42;\n';
  await publish(request, `${head}${mermaidFence(source)}\n\n${mermaidFence(sequence)}\n\n\`\`\`js\n${js}\`\`\``, true);
  const flowImage = await expectDiagram(row, '宽流程图');
  const sequenceImage = await expectDiagram(row, '会话时序');
  expect(await flowImage.getAttribute('src')).not.toBe(await sequenceImage.getAttribute('src'));
  const wide = row.getByRole('region', { name: 'Mermaid 图表' }).first();
  expect(await wide.evaluate((element) => { element.scrollLeft = 100; return element.scrollLeft; })).toBeGreaterThan(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  const flow = row.locator('.markdown-code-block').first();
  const actions = flow.locator('.markdown-code-toolbar .markdown-code-actions');
  const sourceToggle = actions.getByRole('button', { name: '查看源码' });
  const copy = actions.getByRole('button', { name: '复制代码' });
  await expect(sourceToggle.locator('svg')).toBeVisible();
  await expect(sourceToggle).toHaveText('');
  await sourceToggle.press('Tab');
  await expect(copy).toBeFocused();
  await sourceToggle.press('Enter');
  await expect(flow.getByLabel('mermaid代码')).toContainText('deliberately wide flow');
  await expect(flowImage).toBeHidden();
  await expect(actions.getByRole('button', { name: '查看图表' })).toBeFocused();
  await pauseCopyFeedbackClock(page);
  await copy.click();
  await expect(flow.getByRole('status')).toHaveText('已复制');
  await actions.getByRole('button', { name: '查看图表' }).click();
  await expect(flowImage).toBeVisible();
  const code = row.locator('.markdown-code-block').last();
  await expect(code.locator('.hljs-keyword')).toHaveText('const');
  await code.getByRole('button', { name: '复制代码' }).click();
  await expect(code.getByRole('status')).toHaveText('已复制');
  expect(await page.evaluate(() => (window as typeof window & { __markdownCopiedValues: string[] }).__markdownCopiedValues))
    .toEqual([source, js]);
  await page.clock.resume();

  await page.reload();
  await expectDiagram(row, '宽流程图');
  await expectDiagram(row, '会话时序');

  const userText = `用户图表源码\n\n${mermaidFence(namedFlow('用户的图表'))}`;
  await page.getByLabel('Multivac 草稿').fill(userText);
  await page.getByLabel('发送消息').click();
  const user = page.locator('.chat-row.user').filter({ hasText: '用户图表源码' });
  await expect(user.locator('p')).toHaveText(userText);
  await expect(user.locator('pre, img')).toHaveCount(0);
});

test('Mermaid 语法无效、超限或加载失败时保留源码和其他正文', async ({ page, request }) => {
  // 独立来源的沙箱请求不一定由主页面拦截，直接模拟延迟加载的渲染模块不可用。
  const renderer = /\/mermaid-renderer(?:-[\w-]+)?\.(?:js|ts)(?:\?.*)?$/;
  let blocked = false;
  await page.route(renderer, route => { blocked = true; return route.abort(); });
  const tooLong = `flowchart LR\nA[${'a'.repeat(12_001)}]\n`;
  const failedSource = namedFlow('加载失败');
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (value: string) => { Object.assign(window, { __mermaidCopied: value }); },
    } });
  });
  await publish(request, `# Markdown 验证\n\n${mermaidFence(failedSource)}\n\n${mermaidFence(tooLong)}\n\n**其余正文**`, true);
  await page.goto('/');
  const row = markdownRow(page);
  await expect(row.getByText('无法渲染 Mermaid 图表，已显示源码。')).toBeVisible({ timeout: 10_000 });
  await expect(row.getByText('Mermaid 源码过长，已显示源码。')).toBeVisible();
  await expect(row.getByRole('button', { name: '查看源码' })).toHaveCount(0);
  const copy = row.getByRole('button', { name: '复制代码' });
  await expect(copy).toHaveCount(2);
  await copy.first().click();
  expect(await page.evaluate(() => (window as typeof window & { __mermaidCopied: string }).__mermaidCopied)).toBe(failedSource);
  await expect(row.getByText('其余正文')).toBeVisible();

  expect(blocked).toBe(true);
  await page.unroute(renderer);
  await publish(request, `${mermaidFence('flowchart LR\nA -->\n')}\n\n${mermaidFence(namedFlow('可用的图表'))}`, true, 'assistant:mermaid:mixed');
  await page.reload();
  const mixed = page.locator('.chat-row.assistant').filter({ has: page.getByRole('img', { name: '可用的图表' }) });
  await expectDiagram(mixed, '可用的图表');
  await expect(mixed.getByText('无法渲染 Mermaid 图表，已显示源码。')).toBeVisible();
  await expect(mixed.getByLabel('mermaid代码')).toContainText('A -->');
});

test('Mermaid 图表使用静态图片，图内链接和外部资源不会打开', async ({ page, request }) => {
  const requests: string[] = [];
  await page.route('https://example.com/**', (route) => { requests.push(route.request().url()); return route.abort(); });
  const linked = `${namedFlow('静态图表')}click B "https://example.com/diagram-link"\n`;
  const remoteImage = 'flowchart LR\nA@{ img: "https://example.com/diagram.png", h: 48, w: 48 }\n';
  await publish(request, `# Markdown 验证\n\n${mermaidFence(linked)}\n\n${mermaidFence(remoteImage)}`, true);
  await page.goto('/');
  const row = markdownRow(page);
  // 等两段源码随会话一起挂载后，再计图表渲染时间。
  await expect(row.locator('.markdown-code-block')).toHaveCount(2);
  const image = await expectDiagram(row, '静态图表');
  await image.click();
  await expect(row.getByRole('link')).toHaveCount(0);
  const resourceBlock = row.locator('.markdown-code-block').last();
  await expect(resourceBlock.getByRole('img').or(resourceBlock.getByText('无法渲染 Mermaid 图表，已显示源码。'))).toBeVisible();
  await expect(page.locator('iframe[title="Mermaid 渲染器"]')).toHaveAttribute('sandbox', 'allow-scripts');
  expect(requests).toEqual([]);
});

test('工作区切换会话后隔离迟到图表，任务会话独立渲染并支持刷新', async ({ page, request }) => {
  for (const [sessionId, title] of [['mermaid-old', '图表工作会话甲'], ['mermaid-new', '图表工作会话乙']]) {
    expect((await request.post(`${fakeApiRoot}/api/sessions`, { data: { sessionId, title } })).ok()).toBe(true);
  }
  expect((await request.put(`${fakeApiRoot}/api/workspaces/default/scene`, { data: {
    parallelCount: 2, slots: ['mermaid-old', 'mermaid-new'], focusedSessionId: 'mermaid-old', viewMode: 'focus', widths: { 2: [0.5, 0.5] }, barVisible: true,
  } })).ok()).toBe(true);
  const title = '图表任务会话';
  const created = await request.post(`${fakeApiRoot}/api/tasks`, { data: {
    commandId: crypto.randomUUID(), title, goal: mermaidFence(namedFlow('任务目标中的源码')),
  } });
  expect(created.ok()).toBe(true);
  const { task } = await created.json();
  expect((await request.post(`${fakeApiRoot}/api/tasks/${task.taskId}/control`, { data: {
    commandId: crypto.randomUUID(), revision: task.revision, action: 'start',
  } })).ok()).toBe(true);
  let taskSessionId: string;
  await expect.poll(async () => {
    const current = (await (await request.get(`${fakeApiRoot}/api/tasks/${task.taskId}`)).json()).task;
    taskSessionId = current.sessionId;
    return current.status;
  }).toBe('waiting');
  const messageId = 'assistant:mermaid:reused';
  await publish(request, mermaidFence(namedFlow('甲的图表')), true, messageId, 'mermaid-old');
  await publish(request, mermaidFence(namedFlow('乙的图表')), true, messageId, 'mermaid-new');
  await publish(request, mermaidFence(namedFlow('任务的图表')), true, messageId, taskSessionId!);

  await page.addInitScript(() => {
    // 暂存首张图表真正返回的结果，等界面切到乙再交给原处理函数。
    if (window !== window.top || sessionStorage.getItem('mermaid-result-released')) return;
    const descriptor = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage')!;
    let held = false;
    Object.defineProperty(MessagePort.prototype, 'onmessage', { ...descriptor, set(handler: MessagePort['onmessage']) {
      descriptor.set!.call(this, handler && function (this: MessagePort, event: MessageEvent) {
        if (!held && typeof event.data?.src === 'string' && event.data.src.startsWith('data:image/svg+xml,')) {
          held = true;
          Object.assign(window, { __releaseMermaidResult: () => {
            sessionStorage.setItem('mermaid-result-released', '1');
            handler.call(this, event);
          } });
        } else {
          handler.call(this, event);
        }
      });
    } });
  });
  await page.goto('/');
  await openPanel(page, 'workspace');
  const old = page.locator('.conversation-panel[data-session-id="mermaid-old"]');
  const current = page.locator('.conversation-panel[data-session-id="mermaid-new"]');
  await expect(old.getByLabel('mermaid代码')).toContainText('甲的图表');
  await page.waitForFunction(() => '__releaseMermaidResult' in window);
  await page.keyboard.press('ControlOrMeta+K');
  const palette = page.getByRole('dialog', { name: '快速跳转' });
  await palette.getByRole('combobox').fill('图表工作会话乙');
  await expect(palette.locator('.palette-title')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(current.getByLabel('mermaid代码')).toContainText('乙的图表');
  await page.evaluate(() => (window as typeof window & { __releaseMermaidResult: () => void }).__releaseMermaidResult());
  await expectDiagram(current, '乙的图表');
  await expect(current.getByRole('img', { name: '甲的图表' })).toHaveCount(0);

  await openPanel(page, 'management');
  await page.getByRole('complementary', { name: '管理导航' }).getByRole('button', { name: '任务', exact: true }).click();
  await page.getByRole('button', { name: `查看任务：${title}`, exact: true }).click();
  await expandTaskDetail(page);
  const inspector = page.getByRole('complementary', { name: '任务详情' });
  await expect(inspector.getByLabel('mermaid代码')).toContainText('任务目标中的源码');
  await inspector.getByRole('button', { name: `打开任务会话：${title}`, exact: true }).click();
  const taskPanel = page.getByRole('region', { name: '任务会话视图' });
  await expectDiagram(taskPanel, '任务的图表');
  await page.reload();
  await expectDiagram(taskPanel, '任务的图表');
});
