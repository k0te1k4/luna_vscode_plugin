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
exports.LunaAssistantService = void 0;
const path = __importStar(require("path"));
const fs = __importStar(require("fs/promises"));
const vscode = __importStar(require("vscode"));
const config_1 = require("./config");
const yandexClient_1 = require("./yandexClient");
const aiStudioClient_1 = require("./aiStudioClient");
const openaiCompatClient_1 = require("./openaiCompatClient");
const lunaPrompts_1 = require("./lunaPrompts");
const vectorStoreManager_1 = require("./vectorStoreManager");
const localWikiIndex_1 = require("./localWikiIndex");
const standards_1 = require("./standards");
async function deleteFilesBestEffort(client, fileIds, signal) {
    const concurrency = 3;
    let idx = 0;
    const workers = [];
    const runOne = async () => {
        for (;;) {
            if (signal === null || signal === void 0 ? void 0 : signal.aborted)
                return;
            const i = idx++;
            if (i >= fileIds.length)
                return;
            try {
                await client.deleteFile(fileIds[i]);
            }
            catch (_a) {
                // ignore
            }
        }
    };
    for (let i = 0; i < Math.min(concurrency, fileIds.length); i++)
        workers.push(runOne());
    await Promise.all(workers);
}
class LunaAssistantService {
    constructor(context, kb) {
        this.context = context;
        this.kb = kb;
        const sub = vscode.window.onDidChangeActiveTextEditor((ed) => {
            if (ed)
                this.lastActiveEditor = ed;
        });
        this.context.subscriptions.push(sub);
        if (vscode.window.activeTextEditor)
            this.lastActiveEditor = vscode.window.activeTextEditor;
    }
    async isEnabled() {
        return (0, config_1.getAssistantConfig)().enabled;
    }
    async toggleEnabled() {
        const cfg = vscode.workspace.getConfiguration('luna');
        const cur = cfg.get('assistant.enabled', false);
        await cfg.update('assistant.enabled', !cur, vscode.ConfigurationTarget.Workspace);
    }
    async setApiKeyInteractively() {
        const key = await vscode.window.showInputBox({
            prompt: 'Введите Yandex Cloud AI Studio API key (будет сохранён в Secret Storage VS Code)',
            password: true,
            ignoreFocusOut: true
        });
        if (!key)
            return;
        await (0, yandexClient_1.setApiKeyInSecrets)(this.context, key.trim());
        vscode.window.showInformationMessage('API key сохранён.');
    }
    localIndexPath(version) {
        return vscode.Uri.joinPath(this.context.globalStorageUri, 'assistant', version, 'local-wiki-index.json').fsPath;
    }
    async askViaVibeThinker(args) {
        const cfg = (0, config_1.withDerivedDefaults)((0, config_1.getAssistantConfig)());
        if (!cfg.vibeThinkerEnabled)
            throw new Error('VibeThinker выключен. Включите настройку luna.vibeThinker.enabled.');
        if (!cfg.vibeThinkerBaseUrl.trim())
            throw new Error('Не задан luna.vibeThinker.baseUrl.');
        if (!cfg.vibeThinkerModel.trim())
            throw new Error('Не задан luna.vibeThinker.model.');
        const client = new openaiCompatClient_1.OpenAICompatClient({
            baseUrl: cfg.vibeThinkerBaseUrl,
            apiKey: cfg.vibeThinkerApiKey || undefined
        });
        const messages = [
            { role: 'system', content: args.systemPrompt },
            { role: 'user', content: args.userPrompt }
        ];
        const baseSignal = args.token ? abortSignalFromCancellationToken(args.token) : undefined;
        const controller = new AbortController();
        if (baseSignal) {
            if (baseSignal.aborted)
                controller.abort();
            else
                baseSignal.addEventListener('abort', () => controller.abort(), { once: true });
        }
        let streamed = '';
        let loopStopped = false;
        const loopNote = '\n\n[Ответ был принудительно остановлен, потому что модель начала циклически повторять один и тот же текст.]';
        if (args.onDelta) {
            try {
                const result = await client.streamChatCompletion({
                    model: cfg.vibeThinkerModel,
                    messages,
                    temperature: cfg.vibeThinkerTemperature,
                    maxTokens: cfg.vibeThinkerMaxTokens,
                    onDelta: (deltaText) => {
                        var _a, _b, _c;
                        if (!deltaText)
                            return;
                        streamed += deltaText;
                        (_a = args.onDelta) === null || _a === void 0 ? void 0 : _a.call(args, deltaText);
                        if (!loopStopped && detectLoopingOutput(streamed)) {
                            loopStopped = true;
                            const trimmed = trimRepeatedTail(streamed);
                            if (trimmed !== streamed) {
                                const suffix = trimmed.slice(Math.max(0, streamed.length));
                                if (suffix)
                                    (_b = args.onDelta) === null || _b === void 0 ? void 0 : _b.call(args, suffix);
                                streamed = trimmed;
                            }
                            (_c = args.onDelta) === null || _c === void 0 ? void 0 : _c.call(args, loopNote);
                            streamed += loopNote;
                            controller.abort();
                        }
                    },
                    signal: controller.signal
                });
                return sanitizeVibeThinkerAnswer(loopStopped ? streamed : result || streamed, loopStopped);
            }
            catch (e) {
                if (loopStopped || isAbortLikeError(e)) {
                    return sanitizeVibeThinkerAnswer(streamed, loopStopped);
                }
                throw e;
            }
        }
        const full = await client.createChatCompletion({
            model: cfg.vibeThinkerModel,
            messages,
            temperature: cfg.vibeThinkerTemperature,
            maxTokens: cfg.vibeThinkerMaxTokens,
            signal: controller.signal
        });
        return sanitizeVibeThinkerAnswer(full, false);
    }
    async reindexWiki() {
        const folder = this.kb.getActiveFolder();
        if (!folder)
            throw new Error('Откройте папку (workspace) в VS Code.');
        const cfg = (0, config_1.withDerivedDefaults)((0, config_1.getAssistantConfig)());
        if (!cfg.enabled)
            throw new Error('Ассистент выключен. Включите настройку luna.assistant.enabled.');
        const version = this.kb.getVersionForFolder(folder);
        const roots = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `LuNA Assistant: синхронизация базы знаний (${version})`,
            cancellable: true
        }, async (progress, token) => {
            await this.kb.syncDocs(version, progress, token);
            await this.kb.syncUserFiles(version, progress, token);
            return {
                docsRoot: this.kb.docsCacheRoot(version),
                userRoot: this.kb.userFilesCacheRoot(version)
            };
        });
        const count = (await countFilesByExt(roots.docsRoot, new Set(['.md', '.markdown', '.txt']))) +
            (await countFilesByExt(roots.userRoot, new Set(['.md', '.markdown', '.txt'])));
        if (count === 0) {
            throw new Error('В локальном кэше не найдено .md/.markdown/.txt документов для индексации. Сначала загрузите wiki или user-files.');
        }
        const localIndexPath = this.localIndexPath(version);
        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `LuNA Assistant: локальная индексация wiki (${version})`,
            cancellable: true
        }, async (progress, token) => {
            await (0, localWikiIndex_1.buildLocalWikiIndex)({
                roots: [
                    { rootAbs: roots.docsRoot, prefix: 'docs' },
                    { rootAbs: roots.userRoot, prefix: 'user-files' }
                ],
                indexAbsPath: localIndexPath,
                chunkChars: 1200,
                signal: abortSignalFromCancellationToken(token),
                progress
            });
        });
        const apiKey = await (0, yandexClient_1.getApiKeyFromSecrets)(this.context);
        const canDoYandex = !!(apiKey && cfg.yandexFolderId && cfg.generationModelUri);
        if (!canDoYandex) {
            vscode.window.showInformationMessage(`LuNA Assistant: локальный индекс wiki готов (${version}). Облачный Yandex индекс пропущен.`);
            return;
        }
        const client = new aiStudioClient_1.YandexAIStudioClient({ apiKey: apiKey, openaiProject: cfg.yandexFolderId });
        const metaKey = `luna.assistant.reindexMeta.${version}`;
        const prevMeta = this.context.globalState.get(metaKey);
        if (cfg.recreateVectorStoreOnReindex && (prevMeta === null || prevMeta === void 0 ? void 0 : prevMeta.vectorStoreId)) {
            await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: `LuNA Assistant: удаление старого Vector Store (${version})`,
                cancellable: true
            }, async (_progress, token) => {
                try {
                    await client.deleteVectorStore(prevMeta.vectorStoreId);
                }
                catch (_a) {
                    // ignore
                }
                await deleteFilesBestEffort(client, prevMeta.uploadedFileIds || [], abortSignalFromCancellationToken(token));
            });
        }
        const storedKey = `luna.assistant.vectorStoreId.${version}`;
        const cfgVectorStoreId = cfg.vectorStoreId || this.context.globalState.get(storedKey) || '';
        const cfgWithVectorStore = { ...cfg, vectorStoreId: cfgVectorStoreId };
        const res = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `LuNA Assistant: создание Vector Store + загрузка файлов (${version})`,
            cancellable: true
        }, async (progress, token) => {
            return await (0, vectorStoreManager_1.ensureVectorStoreWithFiles)({
                client,
                cfg: cfgWithVectorStore,
                kbVersion: version,
                roots: [
                    { rootAbs: roots.docsRoot, prefix: 'docs' },
                    { rootAbs: roots.userRoot, prefix: 'user-files' }
                ],
                progress,
                cancellationToken: token
            });
        });
        await this.context.globalState.update(storedKey, res.vectorStoreId);
        await this.context.globalState.update(metaKey, {
            vectorStoreId: res.vectorStoreId,
            uploadedFileIds: res.uploadedFileIds || [],
            createdAtIso: new Date().toISOString()
        });
        vscode.window.showInformationMessage(`LuNA Assistant: локальный индекс и Vector Store готовы (${version}).`);
    }
    async ask(question, onDelta) {
        const originalQuestion = String(question !== null && question !== void 0 ? question : '').trim();
        const preparedQuestion = await this.maybeAugmentQuestionWithEditorContext(originalQuestion);
        const cfg = (0, config_1.withDerivedDefaults)((0, config_1.getAssistantConfig)());
        if (!cfg.enabled)
            throw new Error('Ассистент выключен. Включите настройку luna.assistant.enabled.');
        const hasSelection = preparedQuestion.includes('выделенный фрагмент');
        const hasFileContext = preparedQuestion.includes('текущий файл');
        const mode = (0, lunaPrompts_1.detectIntentMode)(originalQuestion, hasSelection, hasFileContext);
        const shouldUseVibe = this.shouldUseVibeThinker(mode, originalQuestion, preparedQuestion, cfg);
        if (shouldUseVibe) {
            return await this.askLocalWithWiki(originalQuestion, preparedQuestion, onDelta);
        }
        return await this.askViaYandex(preparedQuestion, onDelta);
    }
    async checkCodeAgainstStandard(onDelta) {
        const cfg = (0, config_1.withDerivedDefaults)((0, config_1.getAssistantConfig)());
        if (!cfg.enabled)
            throw new Error('Ассистент выключен. Включите настройку luna.assistant.enabled.');
        const ctx = await this.collectStandardCheckContext();
        const docs = await (0, standards_1.loadBundledStandards)(this.context);
        if (!docs.length)
            throw new Error('Не удалось загрузить встроенные файлы стандартов LuNA.');
        const standardsBlock = (0, standards_1.buildStandardCheckKnowledgeBlock)(docs, 14000);
        const version = this.kb.getVersionForFolder(this.kb.getActiveFolder());
        const idx = await (0, localWikiIndex_1.loadLocalWikiIndex)(this.localIndexPath(version));
        const extraTerms = (0, localWikiIndex_1.extractTerms)(`${ctx.queryHint}\n${ctx.promptBlock}`).slice(0, 24);
        const hits = idx ? (0, localWikiIndex_1.searchLocalWikiIndex)(idx, ctx.queryHint, 4, extraTerms) : [];
        const wikiBlock = hits.length
            ? [
                'Additional retrieved project/KB context:',
                ...hits.map((h, i) => {
                    const heading = h.chunk.heading ? ` | ${h.chunk.heading}` : '';
                    return `[KB ${i + 1}: ${h.chunk.sourcePath}${heading}]\n${h.chunk.text}`;
                })
            ].join('\n\n')
            : 'Additional retrieved project/KB context: none.';
        const userPrompt = [
            standardsBlock,
            '',
            wikiBlock,
            '',
            'Code and related project context to audit:',
            ctx.promptBlock,
            '',
            'Task:',
            'Check this code against the LuNA standards. Focus on CLIF, CPF, JAZ and the generic code fragment rules when applicable.',
            'Distinguish between hard violations, likely violations, missing context, and contradictions inside the standards themselves.',
            'When suggesting a fix, keep it concrete and minimal.'
        ].join('\n');
        let answer = '';
        if (cfg.vibeThinkerEnabled) {
            answer = await this.askViaVibeThinker({
                systemPrompt: (0, lunaPrompts_1.getSystemPrompt)('check-standard'),
                userPrompt,
                onDelta
            });
        }
        else {
            answer = await this.askViaYandex(userPrompt, onDelta, 'Ты — технический ассистент по стандартам LuNA. Отвечай по-русски. Проверяй код на соответствие стандарту, не придумывай правила и явно помечай противоречия документации.');
        }
        const sourceLabels = [
            ...ctx.sourceLabels,
            ...docs.map(d => `bundled-standard:${d.name}`),
            ...hits.map(h => `kb:${h.chunk.sourcePath}`)
        ];
        return formatAnswerWithLocalSources(answer, sourceLabels);
    }
    shouldUseVibeThinker(mode, originalQuestion, preparedQuestion, cfg) {
        if (!cfg.vibeThinkerEnabled)
            return false;
        if (mode === 'check-standard')
            return true;
        const hasEditorContext = preparedQuestion !== originalQuestion;
        if (hasEditorContext && cfg.vibeThinkerRouteEditorContextQueries)
            return true;
        if (['explain-file', 'explain-selection', 'fix-code', 'generate-code'].includes(mode))
            return cfg.vibeThinkerPreferForExplain;
        const hasYandexConfigured = !!(cfg.generationModelUri && cfg.yandexFolderId);
        return !hasYandexConfigured;
    }
    async askLocalWithWiki(originalQuestion, preparedQuestion, onDelta) {
        const folder = this.kb.getActiveFolder();
        const version = this.kb.getVersionForFolder(folder);
        const idx = await (0, localWikiIndex_1.loadLocalWikiIndex)(this.localIndexPath(version));
        const hasSelection = preparedQuestion.includes('выделенный фрагмент');
        const hasFileContext = preparedQuestion.includes('текущий файл');
        const mode = (0, lunaPrompts_1.detectIntentMode)(originalQuestion, hasSelection, hasFileContext);
        const extraTerms = (0, localWikiIndex_1.extractTerms)(preparedQuestion).slice(0, 24);
        const hits = idx ? (0, localWikiIndex_1.searchLocalWikiIndex)(idx, `${originalQuestion}\n${preparedQuestion}`, 6, extraTerms) : [];
        const contextBlock = hits.length
            ? [
                'Retrieved context from Luna wiki / local knowledge base. Use it as the primary source of truth when relevant.',
                'If the retrieved context is insufficient, say so explicitly.',
                '',
                ...hits.map((h, i) => {
                    const heading = h.chunk.heading ? ` | ${h.chunk.heading}` : '';
                    return `[Source ${i + 1}: ${h.chunk.sourcePath}${heading}]\n${h.chunk.text}`;
                })
            ].join('\n\n')
            : 'No retrieved wiki context was found. Answer using only the user question and any attached file context. If wiki context is needed, say so explicitly.';
        const userPrompt = [
            contextBlock,
            '',
            'User request:',
            originalQuestion || preparedQuestion,
            '',
            'Attached editor/file context:',
            preparedQuestion === originalQuestion ? '(none)' : preparedQuestion.slice(originalQuestion.length).trim() || '(none)'
        ].join('\n');
        const answer = await this.askViaVibeThinker({
            systemPrompt: (0, lunaPrompts_1.getSystemPrompt)(mode),
            userPrompt,
            onDelta
        });
        return formatAnswerWithLocalSources(answer, hits.map(h => h.chunk.sourcePath));
    }
    async askViaYandex(question, onDelta, instruction) {
        const folder = this.kb.getActiveFolder();
        if (!folder)
            throw new Error('Откройте папку (workspace) в VS Code.');
        const cfg = (0, config_1.withDerivedDefaults)((0, config_1.getAssistantConfig)());
        const apiKey = await (0, yandexClient_1.getApiKeyFromSecrets)(this.context);
        if (!apiKey)
            throw new Error('API key не задан. Запустите команду “LuNA: Set Yandex API Key”.');
        if (!cfg.generationModelUri)
            throw new Error('Не задан luna.assistant.generationModelUri.');
        if (!cfg.yandexFolderId)
            throw new Error('Не задан luna.assistant.yandexFolderId.');
        const version = this.kb.getVersionForFolder(folder);
        const vectorStoreId = this.context.globalState.get(`luna.assistant.vectorStoreId.${version}`);
        if (!vectorStoreId) {
            throw new Error('Vector Store для текущей версии базы знаний не найден. Сначала выполните “LuNA: Reindex Knowledge Base for Assistant”.');
        }
        const client = new aiStudioClient_1.YandexAIStudioClient({ apiKey, openaiProject: cfg.yandexFolderId });
        const defaultInstruction = 'Ты — технический ассистент по LuNA. Отвечай по-русски. Опирайся на базу знаний и указывай источники.';
        const tools = [
            { type: 'file_search', vector_store_ids: [vectorStoreId], max_num_results: cfg.searchMaxResults || 6 }
        ];
        if (cfg.enableWebSearch)
            tools.push({ type: 'web_search' });
        const convKey = `luna.assistant.previousResponseId.${folder.uri.toString()}`;
        const previous = this.context.globalState.get(convKey) || undefined;
        let finalText = '';
        let finalResponse;
        await client.streamResponse({
            model: cfg.generationModelUri,
            previous_response_id: previous,
            input: [
                { role: 'system', content: [{ type: 'input_text', text: instruction || defaultInstruction }] },
                { role: 'user', content: [{ type: 'input_text', text: question }] }
            ],
            tool_choice: 'auto',
            tools
        }, (evt) => {
            var _a, _b;
            if (!evt || typeof evt !== 'object')
                return;
            if (evt.type === 'error')
                throw new Error(evt.message || 'Response stream error');
            if (evt.type === 'response.output_text.delta') {
                const d = (_b = (_a = evt.delta) !== null && _a !== void 0 ? _a : evt.delt) !== null && _b !== void 0 ? _b : '';
                if (d) {
                    finalText += d;
                    onDelta === null || onDelta === void 0 ? void 0 : onDelta(String(d));
                }
            }
            if (evt.type === 'response.completed')
                finalResponse = evt.response;
        });
        if (!finalResponse) {
            finalResponse = await client.createResponse({
                model: cfg.generationModelUri,
                previous_response_id: previous,
                input: [
                    { role: 'system', content: [{ type: 'input_text', text: instruction || defaultInstruction }] },
                    { role: 'user', content: [{ type: 'input_text', text: question }] }
                ],
                tools,
                tool_choice: 'auto'
            });
        }
        const { text, sources } = extractAnswerAndSources(finalResponse);
        finalText = text || finalText;
        if (finalResponse === null || finalResponse === void 0 ? void 0 : finalResponse.id) {
            void this.context.globalState.update(convKey, String(finalResponse.id));
        }
        return formatAnswerWithSources(finalText, sources);
    }
    async maybeAugmentQuestionWithEditorContext(question) {
        const q = String(question !== null && question !== void 0 ? question : '').trim();
        if (!q)
            return q;
        const qNorm = q.toLowerCase();
        const wantSelection = ['в выделенном', 'в выделении', 'в выделенном фрагменте', 'в выделенном коде', 'selected code', 'selection'].some(p => qNorm.includes(p));
        const wantFile = ['в текущем файле', 'в текущей программе', 'в открытой программе', 'в открытом файле', 'в активном файле', 'в активном редакторе', 'в редакторе', 'current file', 'open file', 'active editor'].some(p => qNorm.includes(p));
        if (!wantSelection && !wantFile)
            return q;
        const editor = this.getBestEditor();
        if (!editor)
            return q;
        const doc = editor.document;
        const cfg = (0, config_1.withDerivedDefaults)((0, config_1.getAssistantConfig)());
        let code = '';
        let rangeStr = '';
        if (wantSelection && editor.selection && !editor.selection.isEmpty) {
            const sel = editor.selection;
            code = doc.getText(sel);
            rangeStr = `L${sel.start.line + 1}:${sel.start.character + 1}–L${sel.end.line + 1}:${sel.end.character + 1}`;
        }
        else if (wantFile) {
            code = doc.getText();
            rangeStr = `L1:1–L${doc.lineCount}:1`;
        }
        else {
            return q;
        }
        code = clampTextByChars(code, cfg.editorContextMaxChars || 20000);
        if (!code.trim())
            return q;
        const filePath = vscode.workspace.asRelativePath(doc.uri, false);
        const language = doc.languageId;
        const fence = guessFence(language, filePath);
        const header = wantSelection && editor.selection && !editor.selection.isEmpty
            ? `\n\n---\nКонтекст из активного редактора (выделенный фрагмент)\nФайл: ${filePath}\nДиапазон: ${rangeStr}\nЯзык/тип: ${language}\n\nКод:\n\n`
            : `\n\n---\nКонтекст из активного редактора (текущий файл)\nФайл: ${filePath}\nДиапазон: ${rangeStr}\nЯзык/тип: ${language}\n\nКод:\n\n`;
        return q + header + '```' + fence + '\n' + code + '\n```';
    }
    async collectStandardCheckContext() {
        const editor = this.getBestEditor();
        if (!editor)
            throw new Error('Нет активного редактора с файлом проекта.');
        if (editor.document.uri.scheme !== 'file')
            throw new Error('Проверка стандарта поддерживается только для локальных файлов.');
        const doc = editor.document;
        const cfg = (0, config_1.withDerivedDefaults)((0, config_1.getAssistantConfig)());
        const filePath = vscode.workspace.asRelativePath(doc.uri, false);
        const basename = path.basename(doc.uri.fsPath);
        const isSelection = !!editor.selection && !editor.selection.isEmpty;
        const primaryRange = isSelection
            ? `L${editor.selection.start.line + 1}:${editor.selection.start.character + 1}–L${editor.selection.end.line + 1}:${editor.selection.end.character + 1}`
            : `L1:1–L${doc.lineCount}:1`;
        const primaryCode = clampTextByChars(isSelection ? doc.getText(editor.selection) : doc.getText(), cfg.editorContextMaxChars || 20000);
        if (!primaryCode.trim())
            throw new Error('Текущий файл пустой.');
        const related = await collectRelatedFiles(doc.uri, basename, 3, Math.max(1800, Math.floor((cfg.editorContextMaxChars || 20000) / 6)));
        const promptParts = [
            `Primary file: ${filePath}`,
            `Language: ${doc.languageId}`,
            `Checked range: ${primaryRange}`,
            '',
            'Primary code:',
            '```' + guessFence(doc.languageId, filePath) + '\n' + primaryCode + '\n```'
        ];
        if (related.length) {
            promptParts.push('', 'Related nearby files from the project:');
            for (const rf of related) {
                promptParts.push(`[Related file: ${rf.label}]`);
                promptParts.push('```' + rf.fence + '\n' + rf.text + '\n```');
            }
        }
        const queryHint = `standard check ${basename} ${filePath}`;
        return {
            summary: `${filePath}${isSelection ? ' (selection)' : ''}`,
            promptBlock: promptParts.join('\n'),
            sourceLabels: [filePath, ...related.map(r => r.label)],
            queryHint
        };
    }
    async explainSelection() {
        const editor = vscode.window.activeTextEditor;
        if (!editor)
            throw new Error('Нет активного редактора.');
        const sel = editor.selection;
        if (!sel || sel.isEmpty)
            throw new Error('Нужно выделить фрагмент кода для объяснения.');
        const answer = await this.ask('Объясни, что делает код в выделенном фрагменте.');
        this.getOutput().appendLine(answer.trim());
        this.getOutput().show(true);
    }
    async explainFile() {
        const editor = vscode.window.activeTextEditor;
        if (!editor)
            throw new Error('Нет активного редактора.');
        const answer = await this.ask('Объясни, что делает код в текущем файле.');
        this.getOutput().appendLine(answer.trim());
        this.getOutput().show(true);
    }
    async handleVersionChange(folder, oldVersion, newVersion) {
        const convKey = `luna.assistant.previousResponseId.${folder.uri.toString()}`;
        await this.context.globalState.update(convKey, undefined);
        const oldVsKey = `luna.assistant.vectorStoreId.${oldVersion}`;
        const oldVsId = this.context.globalState.get(oldVsKey) || '';
        if (oldVsId) {
            try {
                const cfg = (0, config_1.withDerivedDefaults)((0, config_1.getAssistantConfig)());
                const apiKey = await (0, yandexClient_1.getApiKeyFromSecrets)(this.context);
                if (apiKey && cfg.yandexFolderId) {
                    const client = new aiStudioClient_1.YandexAIStudioClient({ apiKey, openaiProject: cfg.yandexFolderId });
                    await client.deleteVectorStore(oldVsId);
                }
            }
            catch (_a) {
                // ignore
            }
            await this.context.globalState.update(oldVsKey, undefined);
        }
        try {
            await fs.rm(this.kb.docsCacheRoot(oldVersion), { recursive: true, force: true });
            await fs.rm(this.kb.userFilesCacheRoot(oldVersion), { recursive: true, force: true });
            await fs.rm(this.localIndexPath(oldVersion), { force: true });
        }
        catch (_b) {
            // ignore
        }
        const newVsKey = `luna.assistant.vectorStoreId.${newVersion}`;
        await this.context.globalState.update(newVsKey, undefined);
        vscode.window.showInformationMessage(`LuNA version changed: ${oldVersion} → ${newVersion}. Please run “LuNA: Reindex Knowledge Base for Assistant”.`);
    }
    getOutput() {
        if (!this.output)
            this.output = vscode.window.createOutputChannel('LuNA Assistant');
        return this.output;
    }
    getBestEditor() {
        return vscode.window.activeTextEditor || this.lastActiveEditor || vscode.window.visibleTextEditors.find((e) => { var _a, _b; return ((_b = (_a = e === null || e === void 0 ? void 0 : e.document) === null || _a === void 0 ? void 0 : _a.uri) === null || _b === void 0 ? void 0 : _b.scheme) === 'file'; });
    }
}
exports.LunaAssistantService = LunaAssistantService;
function extractAnswerAndSources(resp) {
    var _a;
    const sources = [];
    const texts = [];
    const output = (resp === null || resp === void 0 ? void 0 : resp.output) || (resp === null || resp === void 0 ? void 0 : resp.output_items) || [];
    for (const item of output) {
        if ((item === null || item === void 0 ? void 0 : item.type) !== 'message')
            continue;
        const content = (item === null || item === void 0 ? void 0 : item.content) || [];
        for (const part of content) {
            if ((part === null || part === void 0 ? void 0 : part.type) === 'output_text') {
                const t = String((part === null || part === void 0 ? void 0 : part.text) || '');
                if (t)
                    texts.push(t);
                const anns = (part === null || part === void 0 ? void 0 : part.annotations) || [];
                for (const a of anns) {
                    const file = (a === null || a === void 0 ? void 0 : a.filename) || ((_a = a === null || a === void 0 ? void 0 : a.file) === null || _a === void 0 ? void 0 : _a.filename) || (a === null || a === void 0 ? void 0 : a.file_name) || (a === null || a === void 0 ? void 0 : a.file_id) || undefined;
                    const quote = (a === null || a === void 0 ? void 0 : a.quote) || (a === null || a === void 0 ? void 0 : a.text) || undefined;
                    const page = typeof (a === null || a === void 0 ? void 0 : a.page_number) === 'number' ? a.page_number : typeof (a === null || a === void 0 ? void 0 : a.page) === 'number' ? a.page : undefined;
                    const line = (a === null || a === void 0 ? void 0 : a.line) || (a === null || a === void 0 ? void 0 : a.location) || undefined;
                    sources.push({ file, quote, page, line });
                }
            }
        }
    }
    return { text: texts.join('').trim(), sources: dedupeSources(sources) };
}
function dedupeSources(srcs) {
    const seen = new Set();
    const out = [];
    for (const s of srcs) {
        const key = JSON.stringify({ f: s.file || '', p: s.page || '', l: s.line || '', q: (s.quote || '').slice(0, 80) });
        if (seen.has(key))
            continue;
        seen.add(key);
        out.push(s);
    }
    return out;
}
function isAbortLikeError(err) {
    const name = String((err === null || err === void 0 ? void 0 : err.name) || '');
    const msg = String((err === null || err === void 0 ? void 0 : err.message) || '');
    return name === 'AbortError' || /aborted|abort/i.test(msg);
}
function normalizeLoopText(text) {
    return String(text || '')
        .toLowerCase()
        .replace(/<think>|<\/think>/g, ' ')
        .replace(/[`*_>#-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}
function detectLoopingOutput(text) {
    const tail = String(text || '').slice(-5000);
    const norm = normalizeLoopText(tail);
    if (norm.length < 800)
        return false;
    for (const blockLen of [120, 180, 260, 360, 520]) {
        if (norm.length < blockLen * 3)
            continue;
        const a = norm.slice(-blockLen);
        const b = norm.slice(-(blockLen * 2), -blockLen);
        const c = norm.slice(-(blockLen * 3), -(blockLen * 2));
        if (a && a === b && b === c)
            return true;
    }
    const lines = tail
        .split(/\n+/)
        .map(s => s.trim())
        .filter(s => s.length >= 40)
        .slice(-10)
        .map(normalizeLoopText);
    if (lines.length >= 4) {
        const last = lines[lines.length - 1];
        const repeats = lines.filter(line => line === last).length;
        if (last.length >= 40 && repeats >= 3)
            return true;
    }
    return /(name, int, int, int, int,?\s*){8,}/i.test(tail);
}
function trimRepeatedTail(text) {
    let out = String(text || '');
    for (const blockLen of [700, 560, 420, 320, 240, 180, 120]) {
        if (out.length < blockLen * 3)
            continue;
        const a = out.slice(-blockLen);
        const b = out.slice(-(blockLen * 2), -blockLen);
        const c = out.slice(-(blockLen * 3), -(blockLen * 2));
        if (normalizeLoopText(a) && normalizeLoopText(a) === normalizeLoopText(b) && normalizeLoopText(b) === normalizeLoopText(c)) {
            out = out.slice(0, -(blockLen * 2));
            break;
        }
    }
    return out.trimEnd();
}
function sanitizeVibeThinkerAnswer(answer, loopStopped) {
    let text = trimRepeatedTail(String(answer || ''));
    if (text.length > 24000)
        text = text.slice(0, 24000).trimEnd() + '\n\n[Ответ был укорочен из-за слишком большого объёма.]';
    if (loopStopped && !text.includes('модель начала циклически повторять')) {
        text += '\n\n[Ответ был принудительно остановлен, потому что модель начала циклически повторять один и тот же текст.]';
    }
    return text;
}
function formatAnswerWithSources(answer, sources) {
    const base = (answer || '').trim();
    if (!sources.length)
        return base;
    const srcText = sources
        .map((s, i) => `${i + 1}. ${s.file || 'unknown'}${s.page ? ` (p.${s.page})` : ''}${s.line ? ` [${s.line}]` : ''}`)
        .join('\n');
    return `${base}\n\nИсточники:\n${srcText}`;
}
function formatAnswerWithLocalSources(answer, sources) {
    const uniq = Array.from(new Set(sources.filter(Boolean)));
    if (!uniq.length)
        return (answer || '').trim();
    return `${(answer || '').trim()}\n\nИсточники:\n${uniq.map((s, i) => `${i + 1}. ${s}`).join('\n')}`;
}
function clampTextByChars(text, maxChars) {
    if (!text || text.length <= maxChars)
        return text;
    return text.slice(0, maxChars) + '\n\n[... text truncated ...]';
}
function guessFence(language, filePath) {
    if (language === 'cpp' || /\.(cc|cpp|cxx|hpp|hh|h)$/i.test(filePath))
        return 'cpp';
    if (language === 'json' || /manifest(\.json)?$/i.test(filePath) || /\.(clif|cpf|jaz|json)$/i.test(filePath))
        return 'json';
    if (language === 'luna' || /\.fa$/i.test(filePath))
        return 'luna';
    if (/\.(sh|bash)$/i.test(filePath))
        return 'bash';
    if (/\.py$/i.test(filePath))
        return 'python';
    return language || '';
}
async function countFilesByExt(root, exts) {
    let count = 0;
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
            if (e.isDirectory())
                await walk(abs);
            else if (e.isFile()) {
                const ext = path.extname(e.name).toLowerCase();
                if (exts.has(ext))
                    count++;
            }
        }
    }
    await walk(root);
    return count;
}
function abortSignalFromCancellationToken(token) {
    const c = new AbortController();
    if (token.isCancellationRequested)
        c.abort();
    token.onCancellationRequested(() => c.abort());
    return c.signal;
}
async function collectRelatedFiles(docUri, basename, maxFiles, maxCharsPerFile) {
    const dir = path.dirname(docUri.fsPath);
    let entries = [];
    try {
        entries = await fs.readdir(dir);
    }
    catch (_a) {
        return [];
    }
    const normalizedBase = basename.toLowerCase();
    const stem = basename.replace(/\.[^.]+$/, '').toLowerCase();
    const allowedExts = new Set(['.json', '.clif', '.cpf', '.jaz', '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.py', '.sh', '.txt', '.md']);
    const picks = [];
    const addIf = (name) => {
        if (name === basename)
            return;
        if (picks.includes(name))
            return;
        const ext = path.extname(name).toLowerCase();
        if (name.toLowerCase() === 'manifest' || name.toLowerCase() === 'manifest.json' || allowedExts.has(ext))
            picks.push(name);
    };
    for (const name of entries) {
        const lower = name.toLowerCase();
        if (lower === 'manifest' || lower === 'manifest.json')
            addIf(name);
    }
    for (const name of entries) {
        const lower = name.toLowerCase();
        if (lower.startsWith(stem + '.') || lower === stem)
            addIf(name);
        if ((normalizedBase === 'manifest' || normalizedBase === 'manifest.json') && allowedExts.has(path.extname(lower)))
            addIf(name);
    }
    for (const name of entries) {
        addIf(name);
        if (picks.length >= maxFiles)
            break;
    }
    const out = [];
    for (const name of picks.slice(0, maxFiles)) {
        const abs = path.join(dir, name);
        try {
            const st = await fs.stat(abs);
            if (!st.isFile() || st.size > 256 * 1024)
                continue;
            const raw = await fs.readFile(abs, 'utf8');
            out.push({
                label: name,
                text: clampTextByChars(raw, maxCharsPerFile),
                fence: guessFence('', name)
            });
        }
        catch (_b) {
            // ignore unreadable sibling
        }
    }
    return out;
}
//# sourceMappingURL=service.js.map