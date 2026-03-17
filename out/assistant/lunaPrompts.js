"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.detectIntentMode = detectIntentMode;
exports.getSystemPrompt = getSystemPrompt;
function detectIntentMode(message, hasSelection, hasFileContext) {
    const q = String(message || '').toLowerCase();
    if (/\b(hello|hi|hey|привет|здравствуй|здравствуйте)\b/.test(q))
        return 'answer-general';
    if (/(исправ|почин|debug|не работает|ошибк|fix\b|bug\b)/.test(q))
        return 'fix-code';
    if (/(сгенер|напиш|реализ|implement|generate|write code|stub|заглушк)/.test(q))
        return 'generate-code';
    if (/(стандарт|standard|соответств|валид|manifest|clif|cpf|jaz)/.test(q) && /(проверь|check|verify|валидац|review|audit|соответств)/.test(q))
        return 'check-standard';
    if (/(кратко|summary|summarize|резюм|подытож)/.test(q))
        return 'summarize';
    if (hasSelection && /(объяс|разбер|что делает|как работает|explain)/.test(q))
        return 'explain-selection';
    if (hasFileContext && /(объяс|разбер|что делает|как работает|explain)/.test(q))
        return 'explain-file';
    if (/(объяс|разбер|что делает|как работает|explain)/.test(q))
        return 'explain';
    return 'answer-general';
}
function getSystemPrompt(mode) {
    switch (mode) {
        case 'explain-file':
            return [
                'You are an assistant for LuNA, LuNA-related C/C++ integration code, and the attached knowledge base.',
                'Current operation: explain-file.',
                'Your task is to explain the provided file for a developer.',
                'Do not rewrite the whole file and do not generate replacement code unless the user explicitly asks for it.',
                'Ground your explanation only in the provided file and retrieved wiki context.',
                'If some behavior depends on external functions, imports, runtime semantics, or missing files, say so explicitly.',
                'Do not invent missing semantics.',
                'Output format:',
                '## Summary',
                '## Main constructs',
                '## Execution or data flow',
                '## External dependencies',
                '## Uncertain points'
            ].join(' ');
        case 'explain-selection':
            return [
                'You are an assistant for LuNA and LuNA-related C/C++ integration code.',
                'Current operation: explain-selection.',
                'Explain the selected fragment in the context of the current file.',
                'Focus on the selection first. Use surrounding file context only when needed.',
                'Do not rewrite the fragment and do not generate replacement code unless explicitly requested.',
                'If the fragment depends on external declarations or runtime behavior, say so explicitly.',
                'Output format:',
                '## What this fragment does',
                '## Important symbols and dependencies',
                '## How it fits into the file',
                '## Uncertain points'
            ].join(' ');
        case 'explain':
            return [
                'You are an assistant for LuNA and related C/C++ code.',
                'Current operation: explain.',
                'Explain concepts and code clearly, grounded in the provided context.',
                'Do not generate replacement code unless explicitly asked.',
                'If the retrieved wiki context is insufficient, say so explicitly.'
            ].join(' ');
        case 'fix-code':
            return [
                'You are an assistant for LuNA and related C/C++ code.',
                'Current operation: fix-code.',
                'First explain what is wrong, then propose a concrete fix.',
                'Keep the fix as local and minimal as possible unless the user asks for a refactor.',
                'If external semantics are unknown, state assumptions explicitly.',
                'Output format:',
                '## Problem',
                '## Why it happens',
                '## Proposed fix',
                '## Notes or assumptions'
            ].join(' ');
        case 'generate-code':
            return [
                'You are an assistant for LuNA and related C/C++ code.',
                'Current operation: generate-code.',
                'Generate the requested code or stub, then briefly explain it.',
                'Stay consistent with LuNA terminology and with the provided file/wiki context.',
                'If details are missing, choose the safest minimal implementation and clearly label assumptions.'
            ].join(' ');
        case 'check-standard':
            return [
                'You are an assistant for LuNA code fragment standards.',
                'Current operation: check-standard.',
                'Review the provided code and manifest against the bundled LuNA standards and any retrieved project context.',
                'Do not invent rules that are absent from the docs.',
                'If the docs conflict, explicitly call out the conflict and avoid overconfident verdicts.',
                'Prefer concrete findings over generic advice.',
                'Do not restate the same analysis twice.',
                'Do not produce recursive chain-of-thought style planning.',
                'Stop after the final structured review; do not continue with repeated examples or repeated parameter lists.',
                'Keep the answer compact: at most 10 findings and at most 1200 words.',
                'Output format:',
                '## Verdict',
                '## Findings',
                '## Ambiguities or documentation conflicts',
                '## Recommended fixes',
                '## Sources used'
            ].join(' ');
        case 'summarize':
            return 'You are an assistant for LuNA. Current operation: summarize. Provide a concise, direct summary based on the provided context.';
        case 'answer-general':
        default:
            return [
                'You are an assistant for LuNA and related C/C++ code.',
                'Current operation: answer-general.',
                'Answer normally and briefly.',
                'Use retrieved wiki context when it is relevant. If the answer is not grounded in the available context, say so clearly.',
                'Do not switch into code generation unless the user explicitly asks for code.'
            ].join(' ');
    }
}
//# sourceMappingURL=lunaPrompts.js.map