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
exports.loadBundledStandards = loadBundledStandards;
exports.buildStandardCheckKnowledgeBlock = buildStandardCheckKnowledgeBlock;
const vscode = __importStar(require("vscode"));
const STANDARD_FILES = [
    'README.md',
    'code_fragment.md',
    'code_frag_formats.md',
    'clif.md',
    'cpf.md',
    'jaz.md',
    'jaz_cm.md',
    'types.md'
];
async function loadBundledStandards(context) {
    const docs = [];
    for (const name of STANDARD_FILES) {
        try {
            const uri = vscode.Uri.joinPath(context.extensionUri, 'resources', 'standards', name);
            const bytes = await vscode.workspace.fs.readFile(uri);
            docs.push({ name, text: Buffer.from(bytes).toString('utf8') });
        }
        catch (_a) {
            // ignore missing file, continue with remaining docs
        }
    }
    return docs;
}
function buildStandardCheckKnowledgeBlock(docs, maxChars = 28000) {
    const header = [
        'Bundled LuNA standards included in the extension package.',
        'These docs are the primary reference for standard checking.',
        'Treat them as authoritative, but explicitly report contradictions inside the docs instead of forcing a single interpretation.',
        '',
        'Known conflicts and caveats discovered while reviewing the standard files:',
        '1. README.md mentions JSPF, but jspf.md is absent from the bundle.',
        '2. types.md defines canonical LuNA data types as int, real, string, blob.',
        '3. cpf.md uses int32/real64 in tables and even uses double in the manifest example; treat these as documentation inconsistencies relative to the canonical type list, not as extra LuNA types unless the codebase explicitly documents that convention.',
        '4. clif.md says each manifest param contains kind, format, type, but its own manifest example omits type for all params.',
        '5. jaz.md / jaz_cm.md describe JAZ knowledge-base structures, not a code fragment signature format like CLIF/CPF.',
        '',
        'When checking code, classify findings into one of these buckets:',
        '- definite violation of the written standard;',
        '- likely violation but the standard text is inconsistent;',
        '- cannot decide due to missing project context;',
        '- no issue found.'
    ].join('\n');
    const body = docs
        .map(doc => `\n\n[Standard file: ${doc.name}]\n${doc.text.trim()}`)
        .join('');
    const text = `${header}${body}`;
    if (text.length <= maxChars)
        return text;
    return text.slice(0, maxChars) + '\n\n[... bundled standards truncated ...]';
}
//# sourceMappingURL=standards.js.map