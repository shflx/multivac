import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = dirname(fileURLToPath(import.meta.resolve('@excalidraw/excalidraw')));
const check = process.argv.includes('--check');
const search = 'search:{title:"画布搜索",placeholder:"在画布中查找文字…",noMatch:"没有匹配的文字",singleResult:"个结果",multipleResults:"个结果"},';
if (JSON.parse(readFileSync(join(dist, '../../package.json'))).version !== '0.18.1') throw Error('请复核 Excalidraw 补丁');

const fingerprints = new Set([
  'ee5e41838660b1a7d1db4a7222baa43e4927cd11d3abdfb12220e603b167e264', // dev/index.js
  '6a567c767dad4db410ce4eafd43c3fc2e902268742099c6c4633319fda152814', // dev/locales/zh-CN-4MXUOFTH.js
  '565cbc314cf4437d90224aeabf7e4e4ecdaeb9ce7da09740d38b65eb36491281', // dev/chunk-4FTI6OG3.js
  'ace12df7005b9eeface5a6d25667b10f4044c6de6427901ab7e6c1d9a89ba28d', // prod/index.js
  '6ec7c20ed449fb6fd9bcbbc1a1da3d4efd5051881316b005e236b10cb7ea59c8', // prod/locales/zh-CN-LNUGB5OW.js
  'b6d52bc3ae90cf0afdb7ff8d162c1678b3059390a50d8d252729f3e350fd9d00', // prod/chunk-K2UTITRG.js
]);

function patch(file, edits) {
  const original = readFileSync(file, 'utf8');
  let text = original;
  for (const [pattern, replacement, count = 1] of edits) {
    const matches = [...text.matchAll(pattern)];
    if (!matches.length) continue;
    if (matches.length !== count) throw Error(`Excalidraw 补丁匹配数变化: ${pattern}`);
    text = text.replace(pattern, replacement);
  }
  if (!fingerprints.has(createHash('sha256').update(text).digest('hex'))) throw Error(`Excalidraw 文件已漂移: ${file}`);
  if (text !== original) {
    if (check) throw Error(`请运行 node scripts/patch-excalidraw.mjs: ${file}`);
    writeFileSync(file, text);
  }
  return text;
}

for (const mode of ['dev', 'prod']) {
  const path = join(dist, '..', mode);
  const dev = mode === 'dev';
  const fonts = patch(join(path, dev ? 'chunk-4FTI6OG3.js' : 'chunk-K2UTITRG.js'), [
    [/urls\.push\(new URL\(assetUrl, _ExcalidrawFontFace\.ASSETS_FALLBACK_URL\)\);/g, ''],
    [/r\.push\(new URL\(n,jn\.ASSETS_FALLBACK_URL\)\),/g, ''],
    [/(?:__publicField\(_ExcalidrawFontFace|P\(jn),\s*"ASSETS_FALLBACK_URL",[^;]+;/g, ''],
  ]);
  if (/esm\.sh|ASSETS_FALLBACK_URL|https?:[^"'`\s]+\.woff2/.test(fonts)) throw Error('字体存在外部来源');
  const locale = readdirSync(join(path, 'locales')).find(name => /^zh-CN-.*\.js$/.test(name));
  const zh = patch(join(path, 'locales', locale), [
    [dev ? /zh_CN_default = \{\n  labels,/g : /F=\{labels:t,library:a,/g, dev ? `zh_CN_default = {${search}labels,` : `F={${search}labels:t,library:a,`],
    [dev ? /export \{\n  alerts,/g : /export\{i as alerts,/g, dev
      ? 'export const search = zh_CN_default.search;\nexport { alerts,'
      : 'export const search=F.search;export{ i as alerts,'],
  ]);
  if (!zh.includes(search)) throw Error('中文搜索翻译未生效');

  // 这些内建入口没有 UIOptions 开关，必须同时关闭工具、上下文菜单和快捷键。
  const ui = patch(join(path, 'index.js'), dev ? [
    [/return \/\* @__PURE__ \*\/ jsx112\(DefaultSidebarTriggerTunnel.In,[\s\S]*?\) \}\);/g, 'return null;'],
    [/^.*tab: LIBRARY_SIDEBAR_TAB, children:.*$/gm, '', 2],
    [/jsx70\(\s*DropdownMenu_default.Item,\s*\{\s*onSelect: [^\n]+(?:embeddable|mermaid)"[^\n]*\n[^]*?\n            \),/g, '', 2],
    [/jsx70\("div", \{ style: \{ margin: "6px 0".*"Generate" \}\),/g, ''],
    [/actionAddToLibrary,|actionLink,\s*actionCopyElementLink,|actionPaste,/g, '', 5],
    [/showLinkIcon && renderAction\("hyperlink"\),/g, ''],
    [/if \(isCommandPaletteToggleShortcut\(event\)\)/g, 'if (false)'],
    [/actionManager.executeAction\(actionShortcuts\)/g, 'null', 3],
  ] : [
    [/return vo\(o.In,\{children:vo\(no.Trigger,\{\.\.\.e,className:"default-sidebar-trigger",name:pt.name\}\)\}\)/g, 'return null'],
    [/vo\(no.TabTrigger,\{tab:ia,children:jn\}\),|vo\(no.Tab,\{tab:ia,children:vo\(fw,\{\}\)\}\),/g, '', 2],
    [/Me\(Ce.Item,\{onSelect:\(\)=>t.set(?:ActiveTool|OpenDialog)\(\{[^}]+\}\),icon:\w+,"data-testid":"toolbar-embeddable".*?\}\),/g, '', 2],
    [/Me\("div",\{style:\{margin:"6px 0",fontSize:14,fontWeight:600\},children:"Generate"\}\),/g, ''],
    [/\$e,jp,\$e|\$e,Ga,Vc,\$e/g, '$e', 2],
    [/\bQp,/g, '', 2],
    [/m&&t\("hyperlink"\),/g, ''],
    [/window.addEventListener\("keydown",r,\{capture:!0\}\),\(\)=>window.removeEventListener\("keydown",r,\{capture:!0\}\)/g, 'void 0'],
    [/\w+\.executeAction\(wn\)/g, 'null', 3],
  ]);
  if (/toolbar-embeddable|default-sidebar-trigger|\.TabTrigger,\s*\{\s*tab: (?:ia|LIBRARY_SIDEBAR_TAB)/.test(ui)) throw Error('外部工具禁用失败');
}
