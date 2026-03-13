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
exports.getAssistantConfig = getAssistantConfig;
exports.withDerivedDefaults = withDerivedDefaults;
const vscode = __importStar(require("vscode"));
function getAssistantConfig() {
    const cfg = vscode.workspace.getConfiguration('luna');
    return {
        enabled: cfg.get('assistant.enabled', false),
        yandexFolderId: cfg.get('assistant.yandexFolderId', ''),
        vectorStoreId: cfg.get('assistant.vectorStoreId', ''),
        vectorStoreNamePrefix: cfg.get('assistant.vectorStoreNamePrefix', 'luna-kb'),
        recreateVectorStoreOnReindex: cfg.get('assistant.recreateVectorStoreOnReindex', true),
        vectorStoreTtlDays: clamp(cfg.get('assistant.vectorStore.ttlDays', 365), 1, 3650),
        enableWebSearch: cfg.get('assistant.enableWebSearch', false),
        searchMaxResults: clamp(cfg.get('assistant.search.maxResults', 6), 1, 20),
        searchChunkMaxTokens: clamp(cfg.get('assistant.search.chunk.maxTokens', 0), 0, 2048),
        searchChunkOverlapTokens: clamp(cfg.get('assistant.search.chunk.overlapTokens', 0), 0, 1024),
        docEmbeddingModelUri: cfg.get('assistant.docEmbeddingModelUri', ''),
        queryEmbeddingModelUri: cfg.get('assistant.queryEmbeddingModelUri', ''),
        generationModelUri: cfg.get('assistant.generationModelUri', ''),
        vibeThinkerEnabled: cfg.get('vibeThinker.enabled', false),
        vibeThinkerBaseUrl: cfg.get('vibeThinker.baseUrl', 'http://127.0.0.1:11434/v1'),
        vibeThinkerModel: cfg.get('vibeThinker.model', 'VibeThinker'),
        vibeThinkerApiKey: cfg.get('vibeThinker.apiKey', ''),
        vibeThinkerPreferForExplain: cfg.get('vibeThinker.preferForExplain', true),
        vibeThinkerRouteEditorContextQueries: cfg.get('vibeThinker.routeEditorContextQueries', true),
        vibeThinkerTemperature: clamp(cfg.get('vibeThinker.temperature', 0.6), 0, 2),
        vibeThinkerMaxTokens: clamp(cfg.get('vibeThinker.maxTokens', 4096), 128, 65536),
        codeExplainMaxChars: clamp(cfg.get('assistant.codeExplain.maxChars', 16000), 2000, 200000),
        editorContextMaxChars: clamp(cfg.get('assistant.editorContext.maxChars', 20000), 2000, 400000)
    };
}
function clamp(n, lo, hi) {
    if (Number.isNaN(n))
        return lo;
    return Math.max(lo, Math.min(hi, n));
}
/**
 * If user didn't fill explicit model URIs but did fill folderId, we can derive defaults.
 *
 * Per Yandex AI Studio docs:
 *  - emb://<folder_ID>/text-search-doc/latest
 *  - emb://<folder_ID>/text-search-query/latest
 */
function withDerivedDefaults(cfg) {
    if (!cfg.yandexFolderId)
        return cfg;
    return {
        ...cfg,
        docEmbeddingModelUri: cfg.docEmbeddingModelUri || `emb://${cfg.yandexFolderId}/text-search-doc/latest`,
        queryEmbeddingModelUri: cfg.queryEmbeddingModelUri || `emb://${cfg.yandexFolderId}/text-search-query/latest`
    };
}
//# sourceMappingURL=config.js.map