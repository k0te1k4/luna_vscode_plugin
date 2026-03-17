import * as path from 'path';
import * as fs from 'fs/promises';
import * as vscode from 'vscode';
import { getAssistantConfig, withDerivedDefaults } from './config';
import { getApiKeyFromSecrets, setApiKeyInSecrets } from './yandexClient';
import { YandexAIStudioClient } from './aiStudioClient';
import { OpenAICompatClient } from './openaiCompatClient';
import { detectIntentMode, getSystemPrompt } from './lunaPrompts';
import { ensureVectorStoreWithFiles } from './vectorStoreManager';
import { KnowledgeBaseService } from '../kb/service';
import { buildLocalWikiIndex, extractTerms, loadLocalWikiIndex, searchLocalWikiIndex } from './localWikiIndex';
import { buildStandardCheckKnowledgeBlock, loadBundledStandards } from './standards';

type ReindexMeta = {
  vectorStoreId: string;
  uploadedFileIds: string[];
  createdAtIso: string;
};

type SourceRef = { file?: string; quote?: string; page?: number; line?: string };
type StandardCheckContext = {
  summary: string;
  promptBlock: string;
  sourceLabels: string[];
  queryHint: string;
};

async function deleteFilesBestEffort(client: YandexAIStudioClient, fileIds: string[], signal?: AbortSignal): Promise<void> {
  const concurrency = 3;
  let idx = 0;
  const workers: Promise<void>[] = [];
  const runOne = async () => {
    for (;;) {
      if (signal?.aborted) return;
      const i = idx++;
      if (i >= fileIds.length) return;
      try {
        await client.deleteFile(fileIds[i]);
      } catch {
        // ignore
      }
    }
  };
  for (let i = 0; i < Math.min(concurrency, fileIds.length); i++) workers.push(runOne());
  await Promise.all(workers);
}

export class LunaAssistantService {
  private output?: vscode.OutputChannel;
  private lastActiveEditor?: vscode.TextEditor;

  constructor(private readonly context: vscode.ExtensionContext, private readonly kb: KnowledgeBaseService) {
    const sub = vscode.window.onDidChangeActiveTextEditor((ed: vscode.TextEditor | undefined) => {
      if (ed) this.lastActiveEditor = ed;
    });
    this.context.subscriptions.push(sub);
    if (vscode.window.activeTextEditor) this.lastActiveEditor = vscode.window.activeTextEditor;
  }

  async isEnabled(): Promise<boolean> {
    return getAssistantConfig().enabled;
  }

  async toggleEnabled(): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('luna');
    const cur = cfg.get<boolean>('assistant.enabled', false);
    await cfg.update('assistant.enabled', !cur, vscode.ConfigurationTarget.Workspace);
  }

  async setApiKeyInteractively(): Promise<void> {
    const key = await vscode.window.showInputBox({
      prompt: 'Введите Yandex Cloud AI Studio API key (будет сохранён в Secret Storage VS Code)',
      password: true,
      ignoreFocusOut: true
    });
    if (!key) return;
    await setApiKeyInSecrets(this.context, key.trim());
    vscode.window.showInformationMessage('API key сохранён.');
  }

  private localIndexPath(version: string): string {
    return vscode.Uri.joinPath(this.context.globalStorageUri, 'assistant', version, 'local-wiki-index.json').fsPath;
  }

  private async askViaVibeThinker(args: {
    systemPrompt: string;
    userPrompt: string;
    onDelta?: (deltaText: string) => void;
    token?: vscode.CancellationToken;
  }): Promise<string> {
    const cfg = withDerivedDefaults(getAssistantConfig());
    if (!cfg.vibeThinkerEnabled) throw new Error('VibeThinker выключен. Включите настройку luna.vibeThinker.enabled.');
    if (!cfg.vibeThinkerBaseUrl.trim()) throw new Error('Не задан luna.vibeThinker.baseUrl.');
    if (!cfg.vibeThinkerModel.trim()) throw new Error('Не задан luna.vibeThinker.model.');

    const client = new OpenAICompatClient({
      baseUrl: cfg.vibeThinkerBaseUrl,
      apiKey: cfg.vibeThinkerApiKey || undefined
    });

    const messages = [
      { role: 'system' as const, content: args.systemPrompt },
      { role: 'user' as const, content: args.userPrompt }
    ];

    const baseSignal = args.token ? abortSignalFromCancellationToken(args.token) : undefined;
    const controller = new AbortController();
    if (baseSignal) {
      if (baseSignal.aborted) controller.abort();
      else baseSignal.addEventListener('abort', () => controller.abort(), { once: true });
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
            if (!deltaText) return;
            streamed += deltaText;
            args.onDelta?.(deltaText);
            if (!loopStopped && detectLoopingOutput(streamed)) {
              loopStopped = true;
              const trimmed = trimRepeatedTail(streamed);
              if (trimmed !== streamed) {
                const suffix = trimmed.slice(Math.max(0, streamed.length));
                if (suffix) args.onDelta?.(suffix);
                streamed = trimmed;
              }
              args.onDelta?.(loopNote);
              streamed += loopNote;
              controller.abort();
            }
          },
          signal: controller.signal
        });
        return sanitizeVibeThinkerAnswer(loopStopped ? streamed : result || streamed, loopStopped);
      } catch (e: any) {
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

  async reindexWiki(): Promise<void> {
    const folder = this.kb.getActiveFolder();
    if (!folder) throw new Error('Откройте папку (workspace) в VS Code.');

    const cfg = withDerivedDefaults(getAssistantConfig());
    if (!cfg.enabled) throw new Error('Ассистент выключен. Включите настройку luna.assistant.enabled.');

    const version = this.kb.getVersionForFolder(folder);

    const roots = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `LuNA Assistant: синхронизация базы знаний (${version})`,
        cancellable: true
      },
      async (progress: any, token: any) => {
        await this.kb.syncDocs(version, progress, token);
        await this.kb.syncUserFiles(version, progress, token);
        return {
          docsRoot: this.kb.docsCacheRoot(version),
          userRoot: this.kb.userFilesCacheRoot(version)
        };
      }
    );

    const count =
      (await countFilesByExt(roots.docsRoot, new Set(['.md', '.markdown', '.txt']))) +
      (await countFilesByExt(roots.userRoot, new Set(['.md', '.markdown', '.txt'])));
    if (count === 0) {
      throw new Error('В локальном кэше не найдено .md/.markdown/.txt документов для индексации. Сначала загрузите wiki или user-files.');
    }

    const localIndexPath = this.localIndexPath(version);
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `LuNA Assistant: локальная индексация wiki (${version})`,
        cancellable: true
      },
      async (progress: any, token: any) => {
        await buildLocalWikiIndex({
          roots: [
            { rootAbs: roots.docsRoot, prefix: 'docs' },
            { rootAbs: roots.userRoot, prefix: 'user-files' }
          ],
          indexAbsPath: localIndexPath,
          chunkChars: 1200,
          signal: abortSignalFromCancellationToken(token),
          progress
        });
      }
    );

    const apiKey = await getApiKeyFromSecrets(this.context);
    const canDoYandex = !!(apiKey && cfg.yandexFolderId && cfg.generationModelUri);
    if (!canDoYandex) {
      vscode.window.showInformationMessage(`LuNA Assistant: локальный индекс wiki готов (${version}). Облачный Yandex индекс пропущен.`);
      return;
    }

    const client = new YandexAIStudioClient({ apiKey: apiKey!, openaiProject: cfg.yandexFolderId });
    const metaKey = `luna.assistant.reindexMeta.${version}`;
    const prevMeta = this.context.globalState.get<ReindexMeta>(metaKey);
    if (cfg.recreateVectorStoreOnReindex && prevMeta?.vectorStoreId) {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `LuNA Assistant: удаление старого Vector Store (${version})`,
          cancellable: true
        },
        async (_progress: any, token: any) => {
          try {
            await client.deleteVectorStore(prevMeta.vectorStoreId);
          } catch {
            // ignore
          }
          await deleteFilesBestEffort(client, prevMeta.uploadedFileIds || [], abortSignalFromCancellationToken(token));
        }
      );
    }

    const storedKey = `luna.assistant.vectorStoreId.${version}`;
    const cfgVectorStoreId = cfg.vectorStoreId || this.context.globalState.get<string>(storedKey) || '';
    const cfgWithVectorStore = { ...cfg, vectorStoreId: cfgVectorStoreId };

    const res = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `LuNA Assistant: создание Vector Store + загрузка файлов (${version})`,
        cancellable: true
      },
      async (progress: any, token: any) => {
        return await ensureVectorStoreWithFiles({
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
      }
    );

    await this.context.globalState.update(storedKey, res.vectorStoreId);
    await this.context.globalState.update(metaKey, {
      vectorStoreId: res.vectorStoreId,
      uploadedFileIds: res.uploadedFileIds || [],
      createdAtIso: new Date().toISOString()
    } satisfies ReindexMeta);

    vscode.window.showInformationMessage(`LuNA Assistant: локальный индекс и Vector Store готовы (${version}).`);
  }

  async ask(question: string, onDelta?: (deltaText: string) => void): Promise<string> {
    const originalQuestion = String(question ?? '').trim();
    const preparedQuestion = await this.maybeAugmentQuestionWithEditorContext(originalQuestion);
    const cfg = withDerivedDefaults(getAssistantConfig());
    if (!cfg.enabled) throw new Error('Ассистент выключен. Включите настройку luna.assistant.enabled.');

    const hasSelection = preparedQuestion.includes('выделенный фрагмент');
    const hasFileContext = preparedQuestion.includes('текущий файл');
    const mode = detectIntentMode(originalQuestion, hasSelection, hasFileContext);
    const shouldUseVibe = this.shouldUseVibeThinker(mode, originalQuestion, preparedQuestion, cfg);

    if (shouldUseVibe) {
      return await this.askLocalWithWiki(originalQuestion, preparedQuestion, onDelta);
    }

    return await this.askViaYandex(preparedQuestion, onDelta);
  }

  async checkCodeAgainstStandard(onDelta?: (deltaText: string) => void): Promise<string> {
    const cfg = withDerivedDefaults(getAssistantConfig());
    if (!cfg.enabled) throw new Error('Ассистент выключен. Включите настройку luna.assistant.enabled.');

    const ctx = await this.collectStandardCheckContext();
    const docs = await loadBundledStandards(this.context);
    if (!docs.length) throw new Error('Не удалось загрузить встроенные файлы стандартов LuNA.');

    const standardsBlock = buildStandardCheckKnowledgeBlock(docs, 14000);
    const version = this.kb.getVersionForFolder(this.kb.getActiveFolder());
    const idx = await loadLocalWikiIndex(this.localIndexPath(version));
    const extraTerms = extractTerms(`${ctx.queryHint}\n${ctx.promptBlock}`).slice(0, 24);
    const hits = idx ? searchLocalWikiIndex(idx, ctx.queryHint, 4, extraTerms) : [];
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
        systemPrompt: getSystemPrompt('check-standard'),
        userPrompt,
        onDelta
      });
    } else {
      answer = await this.askViaYandex(userPrompt, onDelta, 'Ты — технический ассистент по стандартам LuNA. Отвечай по-русски. Проверяй код на соответствие стандарту, не придумывай правила и явно помечай противоречия документации.');
    }

    const sourceLabels = [
      ...ctx.sourceLabels,
      ...docs.map(d => `bundled-standard:${d.name}`),
      ...hits.map(h => `kb:${h.chunk.sourcePath}`)
    ];
    return formatAnswerWithLocalSources(answer, sourceLabels);
  }

  private shouldUseVibeThinker(mode: string, originalQuestion: string, preparedQuestion: string, cfg: ReturnType<typeof withDerivedDefaults>): boolean {
    if (!cfg.vibeThinkerEnabled) return false;
    if (mode === 'check-standard') return true;

    const hasEditorContext = preparedQuestion !== originalQuestion;
    if (hasEditorContext && cfg.vibeThinkerRouteEditorContextQueries) return true;
    if (['explain-file', 'explain-selection', 'fix-code', 'generate-code'].includes(mode)) return cfg.vibeThinkerPreferForExplain;

    const hasYandexConfigured = !!(cfg.generationModelUri && cfg.yandexFolderId);
    return !hasYandexConfigured;
  }

  private async askLocalWithWiki(originalQuestion: string, preparedQuestion: string, onDelta?: (deltaText: string) => void): Promise<string> {
    const folder = this.kb.getActiveFolder();
    const version = this.kb.getVersionForFolder(folder);
    const idx = await loadLocalWikiIndex(this.localIndexPath(version));

    const hasSelection = preparedQuestion.includes('выделенный фрагмент');
    const hasFileContext = preparedQuestion.includes('текущий файл');
    const mode = detectIntentMode(originalQuestion, hasSelection, hasFileContext);

    const extraTerms = extractTerms(preparedQuestion).slice(0, 24);
    const hits = idx ? searchLocalWikiIndex(idx, `${originalQuestion}\n${preparedQuestion}`, 6, extraTerms) : [];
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
      systemPrompt: getSystemPrompt(mode as any),
      userPrompt,
      onDelta
    });

    return formatAnswerWithLocalSources(answer, hits.map(h => h.chunk.sourcePath));
  }

  private async askViaYandex(question: string, onDelta?: (deltaText: string) => void, instruction?: string): Promise<string> {
    const folder = this.kb.getActiveFolder();
    if (!folder) throw new Error('Откройте папку (workspace) в VS Code.');

    const cfg = withDerivedDefaults(getAssistantConfig());
    const apiKey = await getApiKeyFromSecrets(this.context);
    if (!apiKey) throw new Error('API key не задан. Запустите команду “LuNA: Set Yandex API Key”.');
    if (!cfg.generationModelUri) throw new Error('Не задан luna.assistant.generationModelUri.');
    if (!cfg.yandexFolderId) throw new Error('Не задан luna.assistant.yandexFolderId.');

    const version = this.kb.getVersionForFolder(folder);
    const vectorStoreId = this.context.globalState.get<string>(`luna.assistant.vectorStoreId.${version}`);
    if (!vectorStoreId) {
      throw new Error('Vector Store для текущей версии базы знаний не найден. Сначала выполните “LuNA: Reindex Knowledge Base for Assistant”.');
    }

    const client = new YandexAIStudioClient({ apiKey, openaiProject: cfg.yandexFolderId });
    const defaultInstruction = 'Ты — технический ассистент по LuNA. Отвечай по-русски. Опирайся на базу знаний и указывай источники.';
    const tools: any[] = [
      { type: 'file_search', vector_store_ids: [vectorStoreId], max_num_results: cfg.searchMaxResults || 6 }
    ];
    if (cfg.enableWebSearch) tools.push({ type: 'web_search' });

    const convKey = `luna.assistant.previousResponseId.${folder.uri.toString()}`;
    const previous = this.context.globalState.get<string>(convKey) || undefined;

    let finalText = '';
    let finalResponse: any | undefined;

    await client.streamResponse(
      {
        model: cfg.generationModelUri,
        previous_response_id: previous,
        input: [
          { role: 'system', content: [{ type: 'input_text', text: instruction || defaultInstruction }] },
          { role: 'user', content: [{ type: 'input_text', text: question }] }
        ],
        tool_choice: 'auto',
        tools
      },
      (evt: any) => {
        if (!evt || typeof evt !== 'object') return;
        if (evt.type === 'error') throw new Error(evt.message || 'Response stream error');
        if (evt.type === 'response.output_text.delta') {
          const d = evt.delta ?? evt.delt ?? '';
          if (d) {
            finalText += d;
            onDelta?.(String(d));
          }
        }
        if (evt.type === 'response.completed') finalResponse = evt.response;
      }
    );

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
    if (finalResponse?.id) {
      void this.context.globalState.update(convKey, String(finalResponse.id));
    }
    return formatAnswerWithSources(finalText, sources);
  }

  private async maybeAugmentQuestionWithEditorContext(question: string): Promise<string> {
    const q = String(question ?? '').trim();
    if (!q) return q;

    const qNorm = q.toLowerCase();
    const wantSelection = ['в выделенном', 'в выделении', 'в выделенном фрагменте', 'в выделенном коде', 'selected code', 'selection'].some(p => qNorm.includes(p));
    const wantFile = ['в текущем файле', 'в текущей программе', 'в открытой программе', 'в открытом файле', 'в активном файле', 'в активном редакторе', 'в редакторе', 'current file', 'open file', 'active editor'].some(p => qNorm.includes(p));

    if (!wantSelection && !wantFile) return q;

    const editor = this.getBestEditor();
    if (!editor) return q;

    const doc = editor.document;
    const cfg = withDerivedDefaults(getAssistantConfig());
    let code = '';
    let rangeStr = '';

    if (wantSelection && editor.selection && !editor.selection.isEmpty) {
      const sel = editor.selection;
      code = doc.getText(sel);
      rangeStr = `L${sel.start.line + 1}:${sel.start.character + 1}–L${sel.end.line + 1}:${sel.end.character + 1}`;
    } else if (wantFile) {
      code = doc.getText();
      rangeStr = `L1:1–L${doc.lineCount}:1`;
    } else {
      return q;
    }

    code = clampTextByChars(code, cfg.editorContextMaxChars || 20000);
    if (!code.trim()) return q;

    const filePath = vscode.workspace.asRelativePath(doc.uri, false);
    const language = doc.languageId;
    const fence = guessFence(language, filePath);
    const header = wantSelection && editor.selection && !editor.selection.isEmpty
      ? `\n\n---\nКонтекст из активного редактора (выделенный фрагмент)\nФайл: ${filePath}\nДиапазон: ${rangeStr}\nЯзык/тип: ${language}\n\nКод:\n\n`
      : `\n\n---\nКонтекст из активного редактора (текущий файл)\nФайл: ${filePath}\nДиапазон: ${rangeStr}\nЯзык/тип: ${language}\n\nКод:\n\n`;
    return q + header + '```' + fence + '\n' + code + '\n```';
  }

  private async collectStandardCheckContext(): Promise<StandardCheckContext> {
    const editor = this.getBestEditor();
    if (!editor) throw new Error('Нет активного редактора с файлом проекта.');
    if (editor.document.uri.scheme !== 'file') throw new Error('Проверка стандарта поддерживается только для локальных файлов.');

    const doc = editor.document;
    const cfg = withDerivedDefaults(getAssistantConfig());
    const filePath = vscode.workspace.asRelativePath(doc.uri, false);
    const basename = path.basename(doc.uri.fsPath);
    const isSelection = !!editor.selection && !editor.selection.isEmpty;
    const primaryRange = isSelection
      ? `L${editor.selection.start.line + 1}:${editor.selection.start.character + 1}–L${editor.selection.end.line + 1}:${editor.selection.end.character + 1}`
      : `L1:1–L${doc.lineCount}:1`;
    const primaryCode = clampTextByChars(isSelection ? doc.getText(editor.selection) : doc.getText(), cfg.editorContextMaxChars || 20000);
    if (!primaryCode.trim()) throw new Error('Текущий файл пустой.');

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

  async explainSelection(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) throw new Error('Нет активного редактора.');
    const sel = editor.selection;
    if (!sel || sel.isEmpty) throw new Error('Нужно выделить фрагмент кода для объяснения.');
    const answer = await this.ask('Объясни, что делает код в выделенном фрагменте.');
    this.getOutput().appendLine(answer.trim());
    this.getOutput().show(true);
  }

  async explainFile(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) throw new Error('Нет активного редактора.');
    const answer = await this.ask('Объясни, что делает код в текущем файле.');
    this.getOutput().appendLine(answer.trim());
    this.getOutput().show(true);
  }

  async handleVersionChange(folder: vscode.WorkspaceFolder, oldVersion: string, newVersion: string): Promise<void> {
    const convKey = `luna.assistant.previousResponseId.${folder.uri.toString()}`;
    await this.context.globalState.update(convKey, undefined as any);

    const oldVsKey = `luna.assistant.vectorStoreId.${oldVersion}`;
    const oldVsId = this.context.globalState.get<string>(oldVsKey) || '';
    if (oldVsId) {
      try {
        const cfg = withDerivedDefaults(getAssistantConfig());
        const apiKey = await getApiKeyFromSecrets(this.context);
        if (apiKey && cfg.yandexFolderId) {
          const client = new YandexAIStudioClient({ apiKey, openaiProject: cfg.yandexFolderId });
          await client.deleteVectorStore(oldVsId);
        }
      } catch {
        // ignore
      }
      await this.context.globalState.update(oldVsKey, undefined as any);
    }

    try {
      await fs.rm(this.kb.docsCacheRoot(oldVersion), { recursive: true, force: true } as any);
      await fs.rm(this.kb.userFilesCacheRoot(oldVersion), { recursive: true, force: true } as any);
      await fs.rm(this.localIndexPath(oldVersion), { force: true } as any);
    } catch {
      // ignore
    }

    const newVsKey = `luna.assistant.vectorStoreId.${newVersion}`;
    await this.context.globalState.update(newVsKey, undefined as any);
    vscode.window.showInformationMessage(`LuNA version changed: ${oldVersion} → ${newVersion}. Please run “LuNA: Reindex Knowledge Base for Assistant”.`);
  }

  private getOutput(): vscode.OutputChannel {
    if (!this.output) this.output = vscode.window.createOutputChannel('LuNA Assistant');
    return this.output;
  }

  private getBestEditor(): vscode.TextEditor | undefined {
    return vscode.window.activeTextEditor || this.lastActiveEditor || vscode.window.visibleTextEditors.find((e: vscode.TextEditor) => e?.document?.uri?.scheme === 'file');
  }
}

function extractAnswerAndSources(resp: any): { text: string; sources: SourceRef[] } {
  const sources: SourceRef[] = [];
  const texts: string[] = [];
  const output = resp?.output || resp?.output_items || [];
  for (const item of output) {
    if (item?.type !== 'message') continue;
    const content = item?.content || [];
    for (const part of content) {
      if (part?.type === 'output_text') {
        const t = String(part?.text || '');
        if (t) texts.push(t);
        const anns = part?.annotations || [];
        for (const a of anns) {
          const file = a?.filename || a?.file?.filename || a?.file_name || a?.file_id || undefined;
          const quote = a?.quote || a?.text || undefined;
          const page = typeof a?.page_number === 'number' ? a.page_number : typeof a?.page === 'number' ? a.page : undefined;
          const line = a?.line || a?.location || undefined;
          sources.push({ file, quote, page, line });
        }
      }
    }
  }
  return { text: texts.join('').trim(), sources: dedupeSources(sources) };
}

function dedupeSources(srcs: SourceRef[]): SourceRef[] {
  const seen = new Set<string>();
  const out: SourceRef[] = [];
  for (const s of srcs) {
    const key = JSON.stringify({ f: s.file || '', p: s.page || '', l: s.line || '', q: (s.quote || '').slice(0, 80) });
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}


function isAbortLikeError(err: any): boolean {
  const name = String(err?.name || '');
  const msg = String(err?.message || '');
  return name === 'AbortError' || /aborted|abort/i.test(msg);
}

function normalizeLoopText(text: string): string {
  return String(text || '')
    .toLowerCase()
    .replace(/<think>|<\/think>/g, ' ')
    .replace(/[`*_>#-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function detectLoopingOutput(text: string): boolean {
  const tail = String(text || '').slice(-5000);
  const norm = normalizeLoopText(tail);
  if (norm.length < 800) return false;

  for (const blockLen of [120, 180, 260, 360, 520]) {
    if (norm.length < blockLen * 3) continue;
    const a = norm.slice(-blockLen);
    const b = norm.slice(-(blockLen * 2), -blockLen);
    const c = norm.slice(-(blockLen * 3), -(blockLen * 2));
    if (a && a === b && b === c) return true;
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
    if (last.length >= 40 && repeats >= 3) return true;
  }

  return /(name, int, int, int, int,?\s*){8,}/i.test(tail);
}

function trimRepeatedTail(text: string): string {
  let out = String(text || '');
  for (const blockLen of [700, 560, 420, 320, 240, 180, 120]) {
    if (out.length < blockLen * 3) continue;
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

function sanitizeVibeThinkerAnswer(answer: string, loopStopped: boolean): string {
  let text = trimRepeatedTail(String(answer || ''));
  if (text.length > 24000) text = text.slice(0, 24000).trimEnd() + '\n\n[Ответ был укорочен из-за слишком большого объёма.]';
  if (loopStopped && !text.includes('модель начала циклически повторять')) {
    text += '\n\n[Ответ был принудительно остановлен, потому что модель начала циклически повторять один и тот же текст.]';
  }
  return text;
}

function formatAnswerWithSources(answer: string, sources: SourceRef[]): string {
  const base = (answer || '').trim();
  if (!sources.length) return base;
  const srcText = sources
    .map((s, i) => `${i + 1}. ${s.file || 'unknown'}${s.page ? ` (p.${s.page})` : ''}${s.line ? ` [${s.line}]` : ''}`)
    .join('\n');
  return `${base}\n\nИсточники:\n${srcText}`;
}

function formatAnswerWithLocalSources(answer: string, sources: string[]): string {
  const uniq = Array.from(new Set(sources.filter(Boolean)));
  if (!uniq.length) return (answer || '').trim();
  return `${(answer || '').trim()}\n\nИсточники:\n${uniq.map((s, i) => `${i + 1}. ${s}`).join('\n')}`;
}

function clampTextByChars(text: string, maxChars: number): string {
  if (!text || text.length <= maxChars) return text;
  return text.slice(0, maxChars) + '\n\n[... text truncated ...]';
}

function guessFence(language: string, filePath: string): string {
  if (language === 'cpp' || /\.(cc|cpp|cxx|hpp|hh|h)$/i.test(filePath)) return 'cpp';
  if (language === 'json' || /manifest(\.json)?$/i.test(filePath) || /\.(clif|cpf|jaz|json)$/i.test(filePath)) return 'json';
  if (language === 'luna' || /\.fa$/i.test(filePath)) return 'luna';
  if (/\.(sh|bash)$/i.test(filePath)) return 'bash';
  if (/\.py$/i.test(filePath)) return 'python';
  return language || '';
}

async function countFilesByExt(root: string, exts: Set<string>): Promise<number> {
  let count = 0;
  async function walk(dir: string): Promise<void> {
    let entries: any[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries as any) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) await walk(abs);
      else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        if (exts.has(ext)) count++;
      }
    }
  }
  await walk(root);
  return count;
}

function abortSignalFromCancellationToken(token: vscode.CancellationToken): AbortSignal | undefined {
  const c = new AbortController();
  if (token.isCancellationRequested) c.abort();
  token.onCancellationRequested(() => c.abort());
  return c.signal;
}

async function collectRelatedFiles(docUri: vscode.Uri, basename: string, maxFiles: number, maxCharsPerFile: number): Promise<Array<{ label: string; text: string; fence: string }>> {
  const dir = path.dirname(docUri.fsPath);
  let entries: string[] = [];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return [];
  }
  const normalizedBase = basename.toLowerCase();
  const stem = basename.replace(/\.[^.]+$/, '').toLowerCase();
  const allowedExts = new Set(['.json', '.clif', '.cpf', '.jaz', '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.py', '.sh', '.txt', '.md']);
  const picks: string[] = [];

  const addIf = (name: string) => {
    if (name === basename) return;
    if (picks.includes(name)) return;
    const ext = path.extname(name).toLowerCase();
    if (name.toLowerCase() === 'manifest' || name.toLowerCase() === 'manifest.json' || allowedExts.has(ext)) picks.push(name);
  };

  for (const name of entries) {
    const lower = name.toLowerCase();
    if (lower === 'manifest' || lower === 'manifest.json') addIf(name);
  }
  for (const name of entries) {
    const lower = name.toLowerCase();
    if (lower.startsWith(stem + '.') || lower === stem) addIf(name);
    if ((normalizedBase === 'manifest' || normalizedBase === 'manifest.json') && allowedExts.has(path.extname(lower))) addIf(name);
  }
  for (const name of entries) {
    addIf(name);
    if (picks.length >= maxFiles) break;
  }

  const out: Array<{ label: string; text: string; fence: string }> = [];
  for (const name of picks.slice(0, maxFiles)) {
    const abs = path.join(dir, name);
    try {
      const st = await fs.stat(abs);
      if (!st.isFile() || st.size > 256 * 1024) continue;
      const raw = await fs.readFile(abs, 'utf8');
      out.push({
        label: name,
        text: clampTextByChars(raw, maxCharsPerFile),
        fence: guessFence('', name)
      });
    } catch {
      // ignore unreadable sibling
    }
  }
  return out;
}
