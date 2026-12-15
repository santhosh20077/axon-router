import { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy } from 'lucide-react';

function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  }
  return (
    <div className="message-code">
      <div className="message-code-header">
        <span>{language || 'Code'}</span>
        <button type="button" onClick={copy} aria-label="Copy code">
          {copied ? <Check size={14} /> : <Copy size={14} />}{copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre><code>{code}</code></pre>
    </div>
  );
}

export function ChatMessageBody({ content }: { content: string }) {
  return (
    <div className="message-markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={{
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
      }}>{content}</ReactMarkdown>
    </div>
  );
}
