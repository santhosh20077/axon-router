import { build } from 'esbuild';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const allowed = new Set(['react', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime']);

/** Bundle a self-contained browser preview. User code is never executed on the server. */
export async function compileReactPreview(code: string, language: 'jsx' | 'tsx'): Promise<string> {
  if (!code.trim() || code.length > 100_000) throw new Error('Preview code must contain 1 to 100000 characters');
  const result = await build({
    entryPoints: ['axon-entry'], bundle: true, write: false, platform: 'browser', format: 'iife',
    jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent',
    plugins: [{
      name: 'axon-preview',
      setup(plugin) {
        plugin.onResolve({ filter: /.*/ }, (args) => {
          if (args.kind === 'entry-point' && args.path === 'axon-entry') return { path: 'entry', namespace: 'axon-preview' };
          if (args.namespace !== 'axon-preview') return undefined;
          if (args.importer === 'entry' && args.path === 'axon-user') return { path: 'user', namespace: 'axon-preview' };
          if (allowed.has(args.path)) return { path: require.resolve(args.path) };
          return { errors: [{ text: `Preview imports are limited to React. Unsupported import: ${args.path}` }] };
        });
        plugin.onLoad({ filter: /.*/, namespace: 'axon-preview' }, (args) => args.path === 'entry'
          ? { loader: 'jsx', contents: `import * as User from 'axon-user';
              import { createRoot } from 'react-dom/client';
              const Component = User.default || User.App;
              if (!Component) throw new Error('Export a default component or a named App component.');
              createRoot(document.getElementById('root')).render(<Component />);`, }
          : { loader: language, contents: code });
      },
    }],
    // The virtual entry contains JSX as well.
    tsconfigRaw: { compilerOptions: { jsx: 'react-jsx' } },
  });
  return result.outputFiles[0].text;
}
