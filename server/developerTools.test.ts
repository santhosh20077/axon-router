import assert from 'node:assert/strict';
import test from 'node:test';
import { DEVELOPER_TOOLS, runDeveloperTool } from './developerTools.ts';
import { CODING_TOOL_NAMES } from '../shared/toolProfiles.ts';
import { shouldAttachToolsForPrompt } from './toolProtocol.ts';

test('developer tools return bounded structured results and validate requests', async (t) => {
  assert.equal(DEVELOPER_TOOLS.length, 8);
  assert.ok(DEVELOPER_TOOLS.every((tool) => (CODING_TOOL_NAMES as readonly string[]).includes(tool.name)));
  const requests: Array<{ url: URL; init?: RequestInit }> = [];
  t.mock.method(globalThis, 'fetch', async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push({ url, init });
    const data = url.hostname === 'developer.mozilla.org' ? { documents: [{ title: 'Fetch', mdn_url: '/en-US/docs/Web/API/Fetch_API', summary: 'API' }] }
      : url.pathname.endsWith('/releases/latest') ? { tag_name: 'v1', body: 'Changes' }
      : url.pathname.includes('/search/issues') ? { items: [{ title: 'Bug', html_url: 'https://github.com/a/b/issues/1' }] }
      : url.pathname.includes('/contents/') ? { type: 'file', encoding: 'base64', content: Buffer.from('Hello').toString('base64'), path: 'README.md' }
      : url.pathname.includes('/search/advanced') ? { items: [{ title: 'A &amp; B', accepted_answer_id: 42 }] }
      : url.pathname.includes('/answers/') ? { items: [{ body: '<p>Answer</p>' }] }
      : url.hostname === 'pypi.org' ? { info: { name: 'requests', version: '1' }, vulnerabilities: [] }
      : { vulns: [{ id: 'TEST-1', summary: 'Example' }] };
    return Response.json(data);
  });
  const run = async (name: string, args: Record<string, unknown>) => JSON.parse((await runDeveloperTool(name, args))!);
  assert.equal((await run('mdn_docs_search', { query: 'fetch' })).items[0].title, 'Fetch');
  assert.equal((await run('github_latest_release', { repo: 'a/b' })).tag, 'v1');
  assert.equal((await run('github_issue_search', { query: 'bug' })).items[0].title, 'Bug');
  assert.equal((await run('github_read_file', { repo: 'a/b', path: 'README.md' })).content, 'Hello');
  assert.equal((await run('stackoverflow_search', { query: 'fetch' })).items[0].title, 'A & B');
  assert.equal((await run('stackoverflow_answer', { id: '42' })).items[0].body, '<p>Answer</p>');
  assert.equal((await run('pypi_package_info', { package: 'requests' })).name, 'requests');
  assert.equal((await run('osv_dependency_check', { package: 'react', ecosystem: 'npm', version: '1' })).vulnerabilities[0].id, 'TEST-1');
  assert.equal(requests.at(-1)?.init?.method, 'POST');
  assert.deepEqual(JSON.parse(String(requests.at(-1)?.init?.body)), { package: { name: 'react', ecosystem: 'npm' }, version: '1' });
  assert.ok((await run('github_read_file', { repo: 'a/b', path: '../secret' })).error);
  assert.ok((await run('github_latest_release', { repo: 'a/..' })).error);
  assert.equal(requests.length, 8);
  assert.equal(await runDeveloperTool('unknown', {}), null);
  assert.equal(shouldAttachToolsForPrompt('Debug this traceback', []), true);
});
