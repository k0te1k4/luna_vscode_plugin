"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.OpenAICompatClient = void 0;
class OpenAICompatClient {
    constructor(opts) {
        var _a;
        this.baseUrl = String(opts.baseUrl || '').replace(/\/+$/, '');
        this.apiKey = ((_a = opts.apiKey) === null || _a === void 0 ? void 0 : _a.trim()) || undefined;
    }
    headers(extra) {
        return {
            ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
            ...extra
        };
    }
    async createChatCompletion(args) {
        var _a, _b, _c, _d, _e;
        const res = await fetch(`${this.baseUrl}/chat/completions`, {
            method: 'POST',
            headers: this.headers({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
                model: args.model,
                messages: args.messages,
                temperature: (_a = args.temperature) !== null && _a !== void 0 ? _a : 0.6,
                max_tokens: (_b = args.maxTokens) !== null && _b !== void 0 ? _b : 2048,
                stream: false
            }),
            signal: args.signal
        });
        const text = await res.text();
        if (!res.ok) {
            throw new Error(`OpenAI-compatible API error ${res.status}: ${text}`);
        }
        let json;
        try {
            json = JSON.parse(text);
        }
        catch (_f) {
            return text;
        }
        const content = (_e = (_d = (_c = json === null || json === void 0 ? void 0 : json.choices) === null || _c === void 0 ? void 0 : _c[0]) === null || _d === void 0 ? void 0 : _d.message) === null || _e === void 0 ? void 0 : _e.content;
        if (typeof content === 'string')
            return content;
        if (Array.isArray(content)) {
            return content.map((p) => (typeof (p === null || p === void 0 ? void 0 : p.text) === 'string' ? p.text : '')).join('');
        }
        throw new Error(`Unexpected chat completion response: ${text.slice(0, 800)}`);
    }
    async streamChatCompletion(args) {
        var _a, _b, _c, _d, _e, _f, _g, _h, _j, _k, _l;
        const res = await fetch(`${this.baseUrl}/chat/completions`, {
            method: 'POST',
            headers: this.headers({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
                model: args.model,
                messages: args.messages,
                temperature: (_a = args.temperature) !== null && _a !== void 0 ? _a : 0.6,
                max_tokens: (_b = args.maxTokens) !== null && _b !== void 0 ? _b : 2048,
                stream: true
            }),
            signal: args.signal
        });
        if (!res.ok) {
            const text = await res.text();
            throw new Error(`OpenAI-compatible API error ${res.status}: ${text}`);
        }
        if (!res.body)
            return '';
        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buf = '';
        let full = '';
        for (;;) {
            const { value, done } = await reader.read();
            if (done)
                break;
            buf += decoder.decode(value, { stream: true });
            const parts = buf.split(/\n\n/);
            buf = parts.pop() || '';
            for (const part of parts) {
                const lines = part.split(/\n/);
                for (const line of lines) {
                    const m = /^data:\s*(.*)\s*$/.exec(line);
                    if (!m)
                        continue;
                    const payload = m[1];
                    if (!payload || payload === '[DONE]')
                        continue;
                    try {
                        const evt = JSON.parse(payload);
                        const delta = (_l = (_k = (_f = (_e = (_d = (_c = evt === null || evt === void 0 ? void 0 : evt.choices) === null || _c === void 0 ? void 0 : _c[0]) === null || _d === void 0 ? void 0 : _d.delta) === null || _e === void 0 ? void 0 : _e.content) !== null && _f !== void 0 ? _f : (_j = (_h = (_g = evt === null || evt === void 0 ? void 0 : evt.choices) === null || _g === void 0 ? void 0 : _g[0]) === null || _h === void 0 ? void 0 : _h.message) === null || _j === void 0 ? void 0 : _j.content) !== null && _k !== void 0 ? _k : evt === null || evt === void 0 ? void 0 : evt.delta) !== null && _l !== void 0 ? _l : '';
                        if (typeof delta === 'string' && delta) {
                            full += delta;
                            args.onDelta(delta);
                        }
                    }
                    catch (_m) {
                        // ignore malformed chunks
                    }
                }
            }
        }
        if (!full.trim()) {
            // Some providers may ignore stream=true. Retry once without stream.
            return await this.createChatCompletion({
                model: args.model,
                messages: args.messages,
                temperature: args.temperature,
                maxTokens: args.maxTokens,
                signal: args.signal
            });
        }
        return full;
    }
}
exports.OpenAICompatClient = OpenAICompatClient;
//# sourceMappingURL=openaiCompatClient.js.map