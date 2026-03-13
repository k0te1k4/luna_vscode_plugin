import * as fs from 'fs/promises';
import * as path from 'path';

export type LocalWikiChunk = {
  id: string;
  sourcePath: string;
  heading: string | null;
  text: string;
  terms: string[];
};

export type LocalWikiIndexFile = {
  schemaVersion: 1;
  createdAt: string;
  chunkChars: number;
  roots: string[];
  chunks: LocalWikiChunk[];
};

export async function loadLocalWikiIndex(indexAbsPath: string): Promise<LocalWikiIndexFile | null> {
  try {
    const raw = await fs.readFile(indexAbsPath, 'utf8');
    const parsed = JSON.parse(raw) as LocalWikiIndexFile;
    if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed?.chunks)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function saveLocalWikiIndex(indexAbsPath: string, idx: LocalWikiIndexFile): Promise<void> {
  await fs.mkdir(path.dirname(indexAbsPath), { recursive: true });
  await fs.writeFile(indexAbsPath, JSON.stringify(idx, null, 2), 'utf8');
}

export async function buildLocalWikiIndex(params: {
  roots: Array<{ rootAbs: string; prefix: string }>;
  indexAbsPath: string;
  chunkChars: number;
  signal?: AbortSignal;
  progress?: { report(v: { message?: string; increment?: number }): void };
}): Promise<LocalWikiIndexFile> {
  const chunks: LocalWikiChunk[] = [];
  const files: Array<{ abs: string; rootAbs: string; prefix: string }> = [];

  for (const r of params.roots) {
    const discovered = await collectTextFiles(r.rootAbs);
    for (const abs of discovered) files.push({ abs, rootAbs: r.rootAbs, prefix: r.prefix });
  }

  let done = 0;
  for (const f of files) {
    if (params.signal?.aborted) throw new Error('Cancelled');
    params.progress?.report({ message: `Индексирую ${path.basename(f.abs)}`, increment: files.length ? 100 / files.length : 0 });
    const raw = await fs.readFile(f.abs, 'utf8');
    const rel = normalizeRel(path.relative(f.rootAbs, f.abs));
    const sourcePath = `${f.prefix}/${rel}`;
    const parts = chunkMarkdown(raw, params.chunkChars);
    for (const part of parts) {
      chunks.push({
        id: hashForId(`${sourcePath}\n${part.heading ?? ''}\n${part.text}`),
        sourcePath,
        heading: part.heading,
        text: part.text,
        terms: extractTerms(`${sourcePath}\n${part.heading ?? ''}\n${part.text}`)
      });
    }
    done++;
  }

  const idx: LocalWikiIndexFile = {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    chunkChars: params.chunkChars,
    roots: params.roots.map(r => r.prefix),
    chunks
  };
  await saveLocalWikiIndex(params.indexAbsPath, idx);
  return idx;
}

export function searchLocalWikiIndex(
  idx: LocalWikiIndexFile,
  query: string,
  topK: number,
  extraTerms?: string[]
): Array<{ chunk: LocalWikiChunk; score: number }> {
  const queryTerms = Array.from(new Set([...extractTerms(query), ...(extraTerms ?? [])])).slice(0, 48);
  const queryText = query.toLowerCase();
  const scored: Array<{ chunk: LocalWikiChunk; score: number }> = [];

  for (const chunk of idx.chunks) {
    let score = 0;
    const hay = new Set(chunk.terms);
    for (const t of queryTerms) {
      if (!t) continue;
      if (hay.has(t)) score += 3;
      if (chunk.heading?.toLowerCase().includes(t)) score += 4;
      if (chunk.sourcePath.toLowerCase().includes(t)) score += 4;
      if (chunk.text.toLowerCase().includes(t)) score += 1;
    }

    if (chunk.heading && queryText.includes(chunk.heading.toLowerCase())) score += 10;
    if (queryText.includes(path.posix.basename(chunk.sourcePath).toLowerCase())) score += 8;
    if (/\b(cf|df|request|req_count|locator_cyclic|locator_replicating|import|sub|cpf|clif|ucodes\.cpp)\b/i.test(query) && /\b(cf|df|request|req_count|locator_cyclic|locator_replicating|import|sub|cpf|clif|ucodes\.cpp)\b/i.test(chunk.text)) {
      score += 2;
    }

    if (score > 0) scored.push({ chunk, score });
  }

  scored.sort((a, b) => b.score - a.score || a.chunk.sourcePath.localeCompare(b.chunk.sourcePath));
  return scored.slice(0, Math.max(1, topK));
}

async function collectTextFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries: any[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries as any) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === '.git' || e.name === 'node_modules') continue;
        await walk(abs);
      } else if (e.isFile()) {
        const low = e.name.toLowerCase();
        if (low.endsWith('.md') || low.endsWith('.markdown') || low.endsWith('.txt')) out.push(abs);
      }
    }
  }
  await walk(root);
  out.sort();
  return out;
}

function normalizeRel(rel: string): string {
  return rel.split(path.sep).join('/');
}

function chunkMarkdown(md: string, chunkChars: number): Array<{ heading: string | null; text: string }> {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  type Section = { heading: string | null; lines: string[] };
  const sections: Section[] = [];
  let cur: Section = { heading: null, lines: [] };
  for (const line of lines) {
    const m = /^(#{1,6})\s+(.*)$/.exec(line);
    if (m) {
      if (cur.lines.length) sections.push(cur);
      cur = { heading: (m[2] || '').trim() || null, lines: [line] };
    } else {
      cur.lines.push(line);
    }
  }
  if (cur.lines.length) sections.push(cur);

  const out: Array<{ heading: string | null; text: string }> = [];
  for (const sec of sections) {
    const text = sec.lines.join('\n').trim();
    if (!text) continue;
    if (text.length <= chunkChars) {
      out.push({ heading: sec.heading, text });
      continue;
    }
    const paras = text.split(/\n\n+/g);
    let buf = '';
    for (const p of paras) {
      const next = buf ? `${buf}\n\n${p}` : p;
      if (next.length > chunkChars && buf) {
        out.push({ heading: sec.heading, text: buf.trim() });
        buf = p;
      } else {
        buf = next;
      }
    }
    if (buf.trim()) out.push({ heading: sec.heading, text: buf.trim() });
  }
  return out;
}

export function extractTerms(s: string): string[] {
  const raw = String(s || '').toLowerCase().match(/[a-zа-яё0-9_./:-]{2,}/gi) || [];
  const stop = new Set(['this', 'that', 'with', 'from', 'into', 'для', 'как', 'что', 'это', 'или', 'если', 'then', 'file', 'code', 'current']);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tok of raw) {
    if (stop.has(tok)) continue;
    if (seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
  }
  return out;
}

function hashForId(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}
