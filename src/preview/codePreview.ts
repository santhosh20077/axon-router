export interface PreviewBlock {
  language: string;
  code: string;
}

export function createReactPreviewDocument(bundle: string, css: string): string {
  const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'">`;
  return `<!doctype html>${policy}<style>${css.replace(/<\/style/gi, '<\\/style')}</style><div id="root"></div><script>${bundle.replace(/<\/script/gi, '<\\/script')}</script>`;
}

/** Collect fenced blocks, including the unfinished block during streaming. */
export function extractPreviewBlocks(markdown: string): PreviewBlock[] {
  const blocks: PreviewBlock[] = [];
  const fence = /^\s*```([^\s`\n]*)[^\n]*\n([\s\S]*?)(?:^\s*```[^\n]*(?:\n|$)|$(?![\s\S]))/gm;
  for (const match of markdown.matchAll(fence)) blocks.push({ language: match[1].toLowerCase(), code: match[2].replace(/\n$/, '') });
  return blocks;
}

export function createPreviewDocument(blocks: PreviewBlock[], index: number): string | null {
  const block = blocks[index];
  if (!block || !['html', 'htm', 'svg'].includes(block.language)) return null;
  const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'">`;
  if (block.language === 'svg') return `<!doctype html>${policy}<body>${block.code}</body>`;
  const styles = blocks.filter((b) => b.language === 'css').map((b) => `<style>${b.code.replace(/<\/style/gi, '<\\/style')}</style>`).join('\n');
  const scripts = blocks.filter((b) => ['js', 'javascript'].includes(b.language))
    .map((b) => `<script>${b.code.replace(/<\/script/gi, '<\\/script')}</script>`).join('\n');
  const html = block.code.replace(/^\s*<!doctype[^>]*>/i, '');
  const document = `<!doctype html>${policy}${styles}${html}`;
  return /<\/body\s*>/i.test(document) ? document.replace(/<\/body\s*>/i, () => scripts + '</body>') : document + scripts;
}
