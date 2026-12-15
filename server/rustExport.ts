import fs from 'node:fs';
import path from 'node:path';

export interface RustWorkspaceFile {
  relativePath: string;
  language: string;
  sizeBytes: number;
  content: string;
}

const RUST_ROOT = path.resolve(process.cwd(), 'rust-gateway');

function detectLanguage(relPath: string): string {
  if (relPath.endsWith('.rs')) return 'rust';
  if (relPath.endsWith('.toml')) return 'toml';
  if (relPath.endsWith('Dockerfile')) return 'dockerfile';
  if (relPath.endsWith('.md')) return 'markdown';
  return 'text';
}

function walkRustDir(dir: string, acc: RustWorkspaceFile[]) {
  if (!fs.existsSync(dir)) return;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.resolve(dir, entry.name);
    if (!full.startsWith(RUST_ROOT + path.sep)) continue;
    if (entry.isDirectory()) {
      if (entry.name === 'target' || entry.name.startsWith('.')) continue;
      walkRustDir(full, acc);
    } else if (entry.isFile()) {
      const relativePath = path.relative(RUST_ROOT, full).replace(/\\/g, '/');
      const content = fs.readFileSync(full, 'utf8');
      acc.push({
        relativePath,
        language: detectLanguage(relativePath),
        sizeBytes: Buffer.byteLength(content, 'utf8'),
        content,
      });
    }
  }
}

export function listRustWorkspaceFiles(): RustWorkspaceFile[] {
  const files: RustWorkspaceFile[] = [];
  walkRustDir(RUST_ROOT, files);
  return files;
}

export function buildRustInstallScript(): string {
  const files = listRustWorkspaceFiles();
  const lines: string[] = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'TARGET_DIR="${1:-omniroute-rs}"',
    'echo "Extracting OmniRoute-Lite Rust workspace into $TARGET_DIR..."',
    'mkdir -p "$TARGET_DIR/src"',
  ];

  for (const f of files) {
    const delimiter = `OMNIROUTE_EOF_${f.relativePath.replace(/[^a-zA-Z0-9]/g, '_').toUpperCase()}`;
    const dir = path.posix.dirname(f.relativePath);
    if (dir && dir !== '.') {
      lines.push(`mkdir -p "$TARGET_DIR/${dir}"`);
    }
    lines.push(`cat << '${delimiter}' > "$TARGET_DIR/${f.relativePath}"`);
    lines.push(f.content.replace(/\r\n/g, '\n'));
    lines.push(delimiter);
  }

  lines.push('echo "Done! Next steps:"');
  lines.push('echo "  cd $TARGET_DIR"');
  lines.push('echo "  cargo run --release"');
  return lines.join('\n') + '\n';
}
