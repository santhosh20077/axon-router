import type { NormalizedToolDefinition } from './types.ts';
import { readLimited } from './researchTools.ts';

function tool(name: string, title: string, description: string, fields: Record<string, string>) {
  return { name, title, description, definition: {
    type: 'function' as const,
    function: { name, description, parameters: {
      type: 'object', properties: Object.fromEntries(Object.entries(fields).map(([key, hint]) => [key, { type: 'string', description: hint }])),
      required: Object.keys(fields),
    } },
  } satisfies NormalizedToolDefinition };
}

export const DEVELOPER_TOOLS = [
  tool('mdn_docs_search', 'MDN documentation search', 'Find authoritative web API, JavaScript, CSS and HTML documentation on MDN.', { query: 'Web API or documentation topic' }),
  tool('github_latest_release', 'GitHub latest release', 'Read the latest published release notes and version for a public repository.', { repo: 'Owner/repository' }),
  tool('github_issue_search', 'GitHub issue search', 'Search public GitHub issues for bugs and known fixes.', { query: 'GitHub issue search terms, optionally repo:owner/name' }),
  tool('github_read_file', 'GitHub source reader', 'Read a text file from a public GitHub repository.', { repo: 'Owner/repository', path: 'Repository relative file path, e.g. README.md' }),
  tool('stackoverflow_search', 'Stack Overflow search', 'Find relevant Stack Overflow questions and accepted answer IDs.', { query: 'Programming question or error message' }),
  tool('stackoverflow_answer', 'Stack Overflow answer reader', 'Read a Stack Overflow answer by its numeric answer ID.', { id: 'Numeric answer ID' }),
  tool('pypi_package_info', 'PyPI package information', 'Look up Python package versions, metadata and known latest-release advisories.', { package: 'PyPI project name' }),
  tool('osv_dependency_check', 'Dependency vulnerability check', 'Check a specific open-source package version against OSV advisories.', { package: 'Package name', ecosystem: 'OSV ecosystem, e.g. npm, PyPI, crates.io', version: 'Exact package version' }),
];

const text = (args: Record<string, unknown>, field: string) => String(args[field] ?? '').trim();
const validRepo = (repo: string) => /^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(repo) &&
  !['.', '..'].includes(repo.split('/')[1]);
const decodeHtml = (value: string) => value.replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&amp;/g, '&');

export async function runDeveloperTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string | null> {
  if (!DEVELOPER_TOOLS.some((entry) => entry.name === name)) return null;
  let url: URL;
  let body: string | undefined;
  const invalid = () => JSON.stringify({ error: 'Invalid or missing tool parameters' });
  if (name === 'github_issue_search' || name === 'stackoverflow_search' || name === 'mdn_docs_search') {
    const query = text(args, 'query');
    if (!query || query.length > 250) return invalid();
    url = new URL(name === 'github_issue_search' ? 'https://api.github.com/search/issues'
      : name === 'mdn_docs_search' ? 'https://developer.mozilla.org/api/v1/search' : 'https://api.stackexchange.com/2.3/search/advanced');
    url.search = new URLSearchParams(name === 'mdn_docs_search' ? { q: query, locale: 'en-US' } : name === 'github_issue_search'
      ? { q: `${query} is:issue`, per_page: '5' }
      : { q: query, site: 'stackoverflow', sort: 'relevance', pagesize: '5' }).toString();
  } else if (name === 'github_latest_release') {
    const repo = text(args, 'repo');
    if (!validRepo(repo)) return invalid();
    url = new URL(`https://api.github.com/repos/${repo}/releases/latest`);
  } else if (name === 'github_read_file') {
    const repo = text(args, 'repo');
    const path = text(args, 'path');
    if (!validRepo(repo) || path.length > 300 ||
      !path.split('/').every((part) => /^[a-z0-9_.-]+$/i.test(part) && part !== '.' && part !== '..')) return invalid();
    url = new URL(`https://api.github.com/repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}`);
  } else if (name === 'stackoverflow_answer') {
    const id = text(args, 'id');
    if (!/^\d{1,12}$/.test(id)) return invalid();
    url = new URL(`https://api.stackexchange.com/2.3/answers/${id}?site=stackoverflow&filter=withbody`);
  } else if (name === 'pypi_package_info') {
    const pkg = text(args, 'package');
    if (!/^[a-z0-9][a-z0-9_.-]{0,99}$/i.test(pkg)) return invalid();
    url = new URL(`https://pypi.org/pypi/${pkg}/json`);
  } else {
    const pkg = text(args, 'package'), ecosystem = text(args, 'ecosystem'), version = text(args, 'version');
    if (!pkg || !ecosystem || !version || [pkg, ecosystem, version].some((v) => v.length > 200)) return invalid();
    url = new URL('https://api.osv.dev/v1/query');
    body = JSON.stringify({ package: { name: pkg, ecosystem }, version });
  }
  const timeout = AbortSignal.timeout(12000);
  const response = await fetch(url, { method: body ? 'POST' : 'GET', body, redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { 'User-Agent': 'AXON-Router/1.0 (developer tools)', Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) } });
  if (!response.ok) {
    await response.body?.cancel();
    return JSON.stringify({ error: `Source returned HTTP ${response.status}`, source: url.origin });
  }
  const data = JSON.parse(await readLimited(response));
  if (name === 'mdn_docs_search') return JSON.stringify({ items: (data.documents ?? []).slice(0, 5).map((r: Record<string, unknown>) =>
    ({ title: r.title, url: `https://developer.mozilla.org${r.mdn_url}`, summary: r.summary })) });
  if (name === 'github_latest_release') return JSON.stringify({ tag: data.tag_name, title: data.name, url: data.html_url,
    published: data.published_at, notes: String(data.body ?? '').slice(0, 12000) });
  if (name === 'github_issue_search') return JSON.stringify({ items: (data.items ?? []).slice(0, 5).map((r: Record<string, unknown>) =>
    ({ title: r.title, url: r.html_url, state: r.state, excerpt: String(r.body ?? '').slice(0, 1200) })) });
  if (name === 'github_read_file') {
    if (Array.isArray(data) || data.type !== 'file' || data.encoding !== 'base64') return JSON.stringify({ error: 'Path is not a supported text file' });
    const content = Buffer.from(String(data.content), 'base64').toString('utf8');
    return JSON.stringify({ path: data.path, url: data.html_url, content: content.slice(0, 12000), truncated: content.length > 12000 });
  }
  if (name === 'stackoverflow_search') return JSON.stringify({ items: (data.items ?? []).slice(0, 5).map((r: Record<string, unknown>) =>
    ({ title: decodeHtml(String(r.title ?? '')), url: r.link, score: r.score, acceptedAnswerId: r.accepted_answer_id })) });
  if (name === 'stackoverflow_answer') return JSON.stringify({ items: (data.items ?? []).slice(0, 1).map((r: Record<string, unknown>) =>
    ({ url: r.link, score: r.score, body: String(r.body ?? '').slice(0, 12000) })) });
  if (name === 'pypi_package_info') return JSON.stringify({ name: data.info?.name, version: data.info?.version,
    summary: data.info?.summary, projectUrls: data.info?.project_urls, vulnerabilities: (data.vulnerabilities ?? []).slice(0, 10) });
  return JSON.stringify({ vulnerabilities: (data.vulns ?? []).slice(0, 10).map((r: Record<string, unknown>) =>
    ({ id: r.id, summary: r.summary, aliases: r.aliases, modified: r.modified, severity: r.severity })),
    incomplete: Boolean(data.next_page_token) || (data.vulns?.length ?? 0) > 10 });
}
