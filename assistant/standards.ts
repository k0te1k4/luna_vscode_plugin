import * as vscode from 'vscode';

const STANDARD_FILES = [
  'README.md',
  'code_fragment.md',
  'code_frag_formats.md',
  'clif.md',
  'cpf.md',
  'jaz.md',
  'jaz_cm.md',
  'types.md'
] as const;

export type StandardDoc = {
  name: string;
  text: string;
};

export async function loadBundledStandards(context: vscode.ExtensionContext): Promise<StandardDoc[]> {
  const docs: StandardDoc[] = [];
  for (const name of STANDARD_FILES) {
    try {
      const uri = vscode.Uri.joinPath(context.extensionUri, 'resources', 'standards', name);
      const bytes = await vscode.workspace.fs.readFile(uri);
      docs.push({ name, text: Buffer.from(bytes).toString('utf8') });
    } catch {
      // ignore missing file, continue with remaining docs
    }
  }
  return docs;
}

export function buildStandardCheckKnowledgeBlock(docs: StandardDoc[], maxChars = 28000): string {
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
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars) + '\n\n[... bundled standards truncated ...]';
}
