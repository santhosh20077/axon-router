import assert from 'node:assert/strict';
import test from 'node:test';
import { compileReactPreview } from './previewCompiler.ts';
import { RESEARCH_TOOLS, runResearchTool } from './researchTools.ts';
import { createPreviewDocument, createReactPreviewDocument, extractPreviewBlocks } from '../src/preview/codePreview.ts';

test('preview extracts streaming and complete code blocks and isolates documents', () => {
  const blocks = extractPreviewBlocks('Example\n```html\n<h1>Hello</h1>\n```\n```css\nh1{color:red}\n```');
  assert.equal(blocks.length, 2);
  const doc = createPreviewDocument(blocks, 0)!;
  assert.match(doc, /Content-Security-Policy/);
  assert.match(doc, /h1\{color:red\}/);
  assert.equal(createPreviewDocument(blocks, 1), null);
  assert.equal(extractPreviewBlocks('```html\n<p>Streaming')[0].code, '<p>Streaming');
  assert.match(createReactPreviewDocument('console.log("</script>")', ''), /<\\\/script>/);
});

test('React preview bundles TSX and rejects non-React imports', async () => {
  const bundle = await compileReactPreview('export default function App() { const n: number = 2; return <h1>{n}</h1> }', 'tsx');
  assert.ok(bundle.length > 1000);
  await assert.rejects(compileReactPreview("import fs from 'node:fs'; export default fs", 'jsx'), /limited to React/);
  await assert.rejects(compileReactPreview('x'.repeat(100001), 'jsx'), /100000/);
});

test('research tools use fixed public endpoints and return concise results', async (t) => {
  assert.equal(RESEARCH_TOOLS.length, 4);
  const requests: URL[] = [];
  t.mock.method(globalThis, 'fetch', async (input: URL | RequestInfo) => {
    const url = new URL(String(input));
    requests.push(url);
    const data = url.hostname === 'api.github.com' ? { items: [{ full_name: 'a/b', html_url: 'https://github.com/a/b', stargazers_count: 4 }] }
      : url.hostname === 'registry.npmjs.org' ? { name: 'react', version: '1.0' }
      : url.hostname === 'en.wikipedia.org' ? { query: { search: [{ title: 'Example', snippet: '<b>Text</b>' }] } }
      : { message: { items: [{ title: ['Paper'], DOI: '10.1/example' }] } };
    return Response.json(data);
  });
  assert.equal(JSON.parse((await runResearchTool('github_repo_search', { query: 'react' }))!).items[0].name, 'a/b');
  assert.equal(JSON.parse((await runResearchTool('npm_package_info', { package: 'react' }))!).version, '1.0');
  assert.equal(JSON.parse((await runResearchTool('wikipedia_search', { query: 'example' }))!).items[0].excerpt, 'Text');
  assert.equal(JSON.parse((await runResearchTool('crossref_paper_search', { query: 'example' }))!).items[0].doi, '10.1/example');
  assert.equal(requests.length, 4);
  assert.match(await runResearchTool('npm_package_info', { package: '../../secret' }) ?? '', /Invalid/);
  assert.equal(requests.length, 4);
});
