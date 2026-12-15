import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Code2, Copy, Download, Monitor, Smartphone } from 'lucide-react';
import { createPreviewDocument, createReactPreviewDocument, extractPreviewBlocks, type PreviewBlock } from '../preview/codePreview';

const PreviewContext = createContext<PreviewBlock[]>([]);

function CodePreview({ document }: { document: string }) {
  const [source, setSource] = useState(document);
  const [mobile, setMobile] = useState(false);
  const lastUpdate = useRef(Date.now());
  useEffect(() => {
    const timer = window.setTimeout(() => {
      lastUpdate.current = Date.now();
      setSource(document);
    }, Math.max(0, 350 - (Date.now() - lastUpdate.current)));
    return () => window.clearTimeout(timer);
  }, [document]);
  return (
    <div className="code-preview">
      <div className="code-preview-toolbar">
        <span>Sandbox preview</span>
        <button type="button" aria-label="Desktop preview" aria-pressed={!mobile} onClick={() => setMobile(false)}><Monitor size={15} /></button>
        <button type="button" aria-label="Mobile preview" aria-pressed={mobile} onClick={() => setMobile(true)}><Smartphone size={15} /></button>
      </div>
      <iframe title="Code preview" sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={source}
        className={mobile ? 'is-mobile' : ''} />
    </div>
  );
}

function ReactCodePreview({ code, language, css }: { code: string; language: 'jsx' | 'tsx'; css: string }) {
  const [document, setDocument] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch('/api/preview/compile', { method: 'POST', signal: controller.signal,
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, language }) });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Preview compilation failed');
        if (!controller.signal.aborted) {
          setDocument(createReactPreviewDocument(result.bundle, css));
          setError('');
        }
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Preview compilation failed');
      }
    }, 500);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [code, language, css]);
  if (error) return <div role="status" className="preview-error">{error}</div>;
  if (!document) return <div role="status" className="preview-error">Preparing React preview…</div>;
  return <CodePreview document={document} />;
}

function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const [showPreview, setShowPreview] = useState(true);
  const blocks = useContext(PreviewContext);
  const index = blocks.findIndex((block) => block.language === language.toLowerCase() && block.code === code);
  const preview = createPreviewDocument(blocks, index);
  const reactLanguage = index >= 0 && (language === 'jsx' || language === 'tsx') ? language : null;
  const css = blocks.filter((block) => block.language === 'css').map((block) => block.code).join('\n');
  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  }
  function download() {
    const extensions: Record<string, string> = { javascript: 'js', typescript: 'ts', python: 'py', bash: 'sh', html: 'html', htm: 'html' };
    const extension = extensions[language.toLowerCase()] || (/^[a-z0-9]{1,10}$/i.test(language) ? language.toLowerCase() : 'txt');
    const url = URL.createObjectURL(new Blob([code], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `snippet.${extension}`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return (
    <div className="message-code">
      <div className="message-code-header">
        <span>{language || 'Code'}</span>
        <div className="code-block-actions">
        {(preview !== null || reactLanguage) && <button type="button" aria-pressed={showPreview} onClick={() => setShowPreview(!showPreview)}>
          <Code2 size={14} /> {showPreview ? 'View code' : 'Preview'}
        </button>}
        <button type="button" onClick={copy} aria-label="Copy code">
          {copied ? <Check size={14} /> : <Copy size={14} />}{copied ? 'Copied' : 'Copy'}
        </button>
        <button type="button" onClick={download} aria-label="Download code"><Download size={14} /> Download</button>
        </div>
      </div>
      {reactLanguage && showPreview ? <ReactCodePreview code={code} language={reactLanguage} css={css} />
        : preview !== null && showPreview ? <CodePreview document={preview} /> : <pre><code>{code}</code></pre>}
    </div>
  );
}

const markdownComponents: Components = {
        pre({ children }) {
          const child = Array.isArray(children) ? children[0] : children;
          if (child && typeof child === 'object' && 'props' in child) {
            const props = child.props as { className?: string; children?: React.ReactNode };
            const language = /language-([^\s]+)/.exec(props.className || '')?.[1] || '';
            return <CodeBlock language={language} code={String(props.children ?? '').replace(/\n$/, '')} />;
          }
          return <pre>{children}</pre>;
        },
        a({ href, children }) {
          return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
        },
        table({ children }) {
          return <div className="message-table"><table>{children}</table></div>;
        },
};

export function ChatMessageBody({ content }: { content: string }) {
  const blocks = useMemo(() => extractPreviewBlocks(content), [content]);
  return (
    <PreviewContext.Provider value={blocks}><div className="message-markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>{content}</ReactMarkdown>
    </div></PreviewContext.Provider>
  );
}
