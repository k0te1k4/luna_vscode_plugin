"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.loadLocalWikiIndex = loadLocalWikiIndex;
exports.saveLocalWikiIndex = saveLocalWikiIndex;
exports.buildLocalWikiIndex = buildLocalWikiIndex;
exports.searchLocalWikiIndex = searchLocalWikiIndex;
exports.extractTerms = extractTerms;
const fs = __importStar(require("fs/promises"));
const path = __importStar(require("path"));
async function loadLocalWikiIndex(indexAbsPath) {
    try {
        const raw = await fs.readFile(indexAbsPath, 'utf8');
        const parsed = JSON.parse(raw);
        if ((parsed === null || parsed === void 0 ? void 0 : parsed.schemaVersion) !== 1 || !Array.isArray(parsed === null || parsed === void 0 ? void 0 : parsed.chunks))
            return null;
        return parsed;
    }
    catch (_a) {
        return null;
    }
}
async function saveLocalWikiIndex(indexAbsPath, idx) {
    await fs.mkdir(path.dirname(indexAbsPath), { recursive: true });
    await fs.writeFile(indexAbsPath, JSON.stringify(idx, null, 2), 'utf8');
}
async function buildLocalWikiIndex(params) {
    var _a, _b, _c, _d;
    const chunks = [];
    const files = [];
    for (const r of params.roots) {
        const discovered = await collectTextFiles(r.rootAbs);
        for (const abs of discovered)
            files.push({ abs, rootAbs: r.rootAbs, prefix: r.prefix });
    }
    let done = 0;
    for (const f of files) {
        if ((_a = params.signal) === null || _a === void 0 ? void 0 : _a.aborted)
            throw new Error('Cancelled');
        (_b = params.progress) === null || _b === void 0 ? void 0 : _b.report({ message: `Индексирую ${path.basename(f.abs)}`, increment: files.length ? 100 / files.length : 0 });
        const raw = await fs.readFile(f.abs, 'utf8');
        const rel = normalizeRel(path.relative(f.rootAbs, f.abs));
        const sourcePath = `${f.prefix}/${rel}`;
        const parts = chunkMarkdown(raw, params.chunkChars);
        for (const part of parts) {
            chunks.push({
                id: hashForId(`${sourcePath}\n${(_c = part.heading) !== null && _c !== void 0 ? _c : ''}\n${part.text}`),
                sourcePath,
                heading: part.heading,
                text: part.text,
                terms: extractTerms(`${sourcePath}\n${(_d = part.heading) !== null && _d !== void 0 ? _d : ''}\n${part.text}`)
            });
        }
        done++;
    }
    const idx = {
        schemaVersion: 1,
        createdAt: new Date().toISOString(),
        chunkChars: params.chunkChars,
        roots: params.roots.map(r => r.prefix),
        chunks
    };
    await saveLocalWikiIndex(params.indexAbsPath, idx);
    return idx;
}
function searchLocalWikiIndex(idx, query, topK, extraTerms) {
    var _a;
    const queryTerms = Array.from(new Set([...extractTerms(query), ...(extraTerms !== null && extraTerms !== void 0 ? extraTerms : [])])).slice(0, 48);
    const queryText = query.toLowerCase();
    const scored = [];
    for (const chunk of idx.chunks) {
        let score = 0;
        const hay = new Set(chunk.terms);
        for (const t of queryTerms) {
            if (!t)
                continue;
            if (hay.has(t))
                score += 3;
            if ((_a = chunk.heading) === null || _a === void 0 ? void 0 : _a.toLowerCase().includes(t))
                score += 4;
            if (chunk.sourcePath.toLowerCase().includes(t))
                score += 4;
            if (chunk.text.toLowerCase().includes(t))
                score += 1;
        }
        if (chunk.heading && queryText.includes(chunk.heading.toLowerCase()))
            score += 10;
        if (queryText.includes(path.posix.basename(chunk.sourcePath).toLowerCase()))
            score += 8;
        if (/\b(cf|df|request|req_count|locator_cyclic|locator_replicating|import|sub|cpf|clif|ucodes\.cpp)\b/i.test(query) && /\b(cf|df|request|req_count|locator_cyclic|locator_replicating|import|sub|cpf|clif|ucodes\.cpp)\b/i.test(chunk.text)) {
            score += 2;
        }
        if (score > 0)
            scored.push({ chunk, score });
    }
    scored.sort((a, b) => b.score - a.score || a.chunk.sourcePath.localeCompare(b.chunk.sourcePath));
    return scored.slice(0, Math.max(1, topK));
}
async function collectTextFiles(root) {
    const out = [];
    async function walk(dir) {
        let entries;
        try {
            entries = await fs.readdir(dir, { withFileTypes: true });
        }
        catch (_a) {
            return;
        }
        for (const e of entries) {
            const abs = path.join(dir, e.name);
            if (e.isDirectory()) {
                if (e.name === '.git' || e.name === 'node_modules')
                    continue;
                await walk(abs);
            }
            else if (e.isFile()) {
                const low = e.name.toLowerCase();
                if (low.endsWith('.md') || low.endsWith('.markdown') || low.endsWith('.txt'))
                    out.push(abs);
            }
        }
    }
    await walk(root);
    out.sort();
    return out;
}
function normalizeRel(rel) {
    return rel.split(path.sep).join('/');
}
function chunkMarkdown(md, chunkChars) {
    const lines = md.replace(/\r\n/g, '\n').split('\n');
    const sections = [];
    let cur = { heading: null, lines: [] };
    for (const line of lines) {
        const m = /^(#{1,6})\s+(.*)$/.exec(line);
        if (m) {
            if (cur.lines.length)
                sections.push(cur);
            cur = { heading: (m[2] || '').trim() || null, lines: [line] };
        }
        else {
            cur.lines.push(line);
        }
    }
    if (cur.lines.length)
        sections.push(cur);
    const out = [];
    for (const sec of sections) {
        const text = sec.lines.join('\n').trim();
        if (!text)
            continue;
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
            }
            else {
                buf = next;
            }
        }
        if (buf.trim())
            out.push({ heading: sec.heading, text: buf.trim() });
    }
    return out;
}
function extractTerms(s) {
    const raw = String(s || '').toLowerCase().match(/[a-zа-яё0-9_./:-]{2,}/gi) || [];
    const stop = new Set(['this', 'that', 'with', 'from', 'into', 'для', 'как', 'что', 'это', 'или', 'если', 'then', 'file', 'code', 'current']);
    const out = [];
    const seen = new Set();
    for (const tok of raw) {
        if (stop.has(tok))
            continue;
        if (seen.has(tok))
            continue;
        seen.add(tok);
        out.push(tok);
    }
    return out;
}
function hashForId(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
}
//# sourceMappingURL=localWikiIndex.js.map