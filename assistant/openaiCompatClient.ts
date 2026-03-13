export type OpenAICompatClientOpts = {
  baseUrl: string;
  apiKey?: string;
};

export type OpenAICompatMessage = {
  role: 'system' | 'user' | 'assistant';
  content: string;
};

export class OpenAICompatClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;

  constructor(opts: OpenAICompatClientOpts) {
    this.baseUrl = String(opts.baseUrl || '').replace(/\/+$/, '');
    this.apiKey = opts.apiKey?.trim() || undefined;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
      ...extra
    };
  }

  async createChatCompletion(args: {
    model: string;
    messages: OpenAICompatMessage[];
    temperature?: number;
    maxTokens?: number;
    signal?: AbortSignal;
  }): Promise<string> {
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        model: args.model,
        messages: args.messages,
        temperature: args.temperature ?? 0.6,
        max_tokens: args.maxTokens ?? 2048,
        stream: false
      }),
      signal: args.signal
    });

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`OpenAI-compatible API error ${res.status}: ${text}`);
    }

    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      return text;
    }

    const content = json?.choices?.[0]?.message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('');
    }
    throw new Error(`Unexpected chat completion response: ${text.slice(0, 800)}`);
  }

  async streamChatCompletion(args: {
    model: string;
    messages: OpenAICompatMessage[];
    temperature?: number;
    maxTokens?: number;
    onDelta: (delta: string) => void;
    signal?: AbortSignal;
  }): Promise<string> {
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        model: args.model,
        messages: args.messages,
        temperature: args.temperature ?? 0.6,
        max_tokens: args.maxTokens ?? 2048,
        stream: true
      }),
      signal: args.signal
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`OpenAI-compatible API error ${res.status}: ${text}`);
    }
    if (!res.body) return '';

    const reader = (res.body as any).getReader();
    const decoder = new TextDecoder('utf-8');
    let buf = '';
    let full = '';

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });

      const parts = buf.split(/\n\n/);
      buf = parts.pop() || '';

      for (const part of parts) {
        const lines = part.split(/\n/);
        for (const line of lines) {
          const m = /^data:\s*(.*)\s*$/.exec(line);
          if (!m) continue;
          const payload = m[1];
          if (!payload || payload === '[DONE]') continue;
          try {
            const evt = JSON.parse(payload);
            const delta =
              evt?.choices?.[0]?.delta?.content ??
              evt?.choices?.[0]?.message?.content ??
              evt?.delta ??
              '';
            if (typeof delta === 'string' && delta) {
              full += delta;
              args.onDelta(delta);
            }
          } catch {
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
