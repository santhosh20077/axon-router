import type { NormalizedToolDefinition } from './types.ts';

const makeTool = (name: string, title: string, description: string, field: string, hint: string) => ({
  name, title, description,
  definition: {
    type: 'function' as const,
    function: { name, description, parameters: {
      type: 'object', properties: { [field]: { type: 'string', description: hint } }, required: [field],
    } },
  } satisfies NormalizedToolDefinition,
});

export const RESEARCH_TOOLS = [
  makeTool('github_repo_search', 'GitHub repository search', 'Find public GitHub repositories and their descriptions, stars and URLs.', 'query', 'GitHub repository search query'),
  makeTool('npm_package_info', 'npm package information', 'Look up the latest public npm package version, license, description and repository.', 'package', 'Exact npm package name, including scope if applicable'),
  makeTool('wikipedia_search', 'Wikipedia search', 'Search English Wikipedia for background sources and article excerpts.', 'query', 'Search terms'),
  makeTool('crossref_paper_search', 'Research paper search', 'Find scholarly works and DOI links using Crossref metadata.', 'query', 'Research topic or paper title'),
];

export async function readLimited(response: globalThis.Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 512_000) throw new Error('Research response exceeded the size limit');
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function runResearchTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string | null> {
  if (!RESEARCH_TOOLS.some((tool) => tool.name === name)) return null;
  const value = String(args[name === 'npm_package_info' ? 'package' : 'query'] ?? '').trim();
  if (!value || value.length > 300) return JSON.stringify({ error: 'Provide a name or query of at most 300 characters' });
  let url: URL;
  if (name === 'github_repo_search') {
    url = new URL('https://api.github.com/search/repositories');
    url.search = new URLSearchParams({ q: value, per_page: '5' }).toString();
  } else if (name === 'npm_package_info') {
    if (!/^(?:@[a-z0-9_.-]+\/)?[a-z0-9_][a-z0-9_.-]*$/i.test(value)) return JSON.stringify({ error: 'Invalid npm package name' });
    url = new URL(`https://registry.npmjs.org/${encodeURIComponent(value)}/latest`);
  } else if (name === 'wikipedia_search') {
    url = new URL('https://en.wikipedia.org/w/api.php');
    url.search = new URLSearchParams({ action: 'query', list: 'search', srsearch: value, srlimit: '5', format: 'json' }).toString();
  } else {
    url = new URL('https://api.crossref.org/works');
    url.search = new URLSearchParams({ query: value, rows: '5', select: 'title,DOI,URL,published,author' }).toString();
  }
  const timeout = AbortSignal.timeout(12000);
  const response = await fetch(url, { redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { 'User-Agent': 'AXON-Router/1.0 (research tools)', Accept: 'application/json' } });
  if (!response.ok) {
    await response.body?.cancel();
    return JSON.stringify({ error: `Source returned HTTP ${response.status}`, source: url.origin });
  }
  const data = JSON.parse(await readLimited(response));
  if (name === 'github_repo_search') return JSON.stringify({ items: (data.items ?? []).slice(0, 5).map((r: Record<string, unknown>) =>
    ({ name: r.full_name, description: r.description, stars: r.stargazers_count, url: r.html_url, language: r.language })) });
  if (name === 'npm_package_info') return JSON.stringify({ name: data.name, version: data.version, description: data.description,
    license: data.license, repository: data.repository?.url, homepage: data.homepage });
  if (name === 'wikipedia_search') return JSON.stringify({ items: (data.query?.search ?? []).slice(0, 5).map((r: { title: string; snippet: string }) =>
    ({ title: r.title, url: `https://en.wikipedia.org/wiki/${encodeURIComponent(r.title.replaceAll(' ', '_'))}`, excerpt: r.snippet.replace(/<[^>]*>/g, '') })) });
  return JSON.stringify({ items: (data.message?.items ?? []).slice(0, 5).map((r: Record<string, unknown>) =>
    ({ title: r.title, doi: r.DOI, url: r.URL, published: r.published })) });
}
