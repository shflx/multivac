import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { NativeSearchEvidenceView } from '../src/features/assistant/native-search-evidence.js';

test('引用只展示安全外链和转义文本，无查询不捏造，提示截断', () => {
  const html = renderToStaticMarkup(NativeSearchEvidenceView({ evidence: { queries: [], truncated: true, citations: [
    { url: 'javascript:alert(1)' }, { url: 'https://user:password@example.com' }, { url: 'https://example.com/', title: '<script>' },
  ] } }));
  assert.doesNotMatch(html, /password|javascript|<script>|查询：/u);
  assert.match(html, /noopener noreferrer.*example.com.*&lt;script&gt;.*截断/u);
});
