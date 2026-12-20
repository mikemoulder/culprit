import OpenAI from 'openai';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Emit, LlmCall } from './types.js';

/**
 * Model access through Fireworks. Every call uses Nexus Auto (model "auto"): it picks a model
 * per request. Routine steps land on the Ultra-fast open models; harder reasoning can be routed
 * to stronger open models, or to Claude when an Anthropic key is supplied.
 * The served model comes back in the `x-firerouter-served-model` header and is recorded.
 */
/** Where a key would come from, without revealing it. */
export function keySource(): 'FIREWORKS_API_KEY' | 'nexus login' | null {
  if (process.env.FIREWORKS_API_KEY) return 'FIREWORKS_API_KEY';
  try { resolveKey(); return 'nexus login'; } catch { return null; }
}

function resolveKey(): string {
  if (process.env.FIREWORKS_API_KEY) return process.env.FIREWORKS_API_KEY;
  // Local dev fallback: the key stored by `nexus login`.
  const nexus = join(homedir(), '.local/bin/nexus');
  if (existsSync(nexus)) {
    const key = execFileSync(nexus, ['key', 'export'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (key.startsWith('fw_')) return key;
  }
  throw new Error('No Fireworks key: set FIREWORKS_API_KEY (or sign in with `nexus login`).');
}

function loadDotEnv() {
  for (const p of [join(process.cwd(), '.env'), join(process.cwd(), '../../.env')]) {
    if (!existsSync(p)) continue;
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && m[2] && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}

export interface ChatOptions {
  purpose: string;
  system: string;
  user: string;
  maxTokens?: number;
  temperature?: number;
  retryOnTruncation?: boolean;
  signal?: AbortSignal;
}

export class Llm {
  private client: OpenAI;
  readonly calls: LlmCall[] = [];
  /** readDotEnv: the repo's own .env files (the board and its CLI). The npm package passes false. */
  constructor(private emit: Emit = () => {}, readonly model = process.env.CULPRIT_MODEL ?? 'auto', readDotEnv = true) {
    if (readDotEnv) loadDotEnv();
    const headers: Record<string, string> = {};
    if (process.env.ANTHROPIC_API_KEY) headers['x-anthropic-api-key'] = process.env.ANTHROPIC_API_KEY;
    this.client = new OpenAI({
      apiKey: resolveKey(),
      baseURL: process.env.FIREWORKS_BASE_URL ?? 'https://api.fireworks.ai/inference/v1',
      defaultHeaders: headers,
      maxRetries: 2,
      timeout: 120_000,
    });
  }

  async chat(o: ChatOptions): Promise<string> {
    const started = performance.now();
    const { data, response } = await this.client.chat.completions
      .create({
        model: this.model,
        messages: [
          { role: 'system', content: o.system },
          { role: 'user', content: o.user },
        ],
        max_tokens: o.maxTokens ?? 4000,
        temperature: o.temperature ?? 0.2,
      }, { signal: o.signal })
      .withResponse();
    const call: LlmCall = {
      purpose: o.purpose,
      requestedModel: this.model,
      servedModel: response.headers.get('x-firerouter-served-model') ?? data.model,
      ms: Math.round(performance.now() - started),
      promptTokens: data.usage?.prompt_tokens,
      completionTokens: data.usage?.completion_tokens,
      traceId: response.headers.get('x-firerouter-trace-id') ?? undefined,
      finishReason: data.choices[0]?.finish_reason ?? undefined,
    };
    this.calls.push(call);
    this.emit({ type: 'llm_call', call });
    const text = stripThinking(data.choices[0]?.message?.content ?? '');
    if (call.finishReason === 'length' && o.retryOnTruncation !== false) {
      // Out of budget mid-answer: retry once with double the budget rather than use a partial reply.
      return this.chat({ ...o, purpose: `${o.purpose} (retry: truncated)`, maxTokens: (o.maxTokens ?? 4000) * 2, retryOnTruncation: false });
    }
    return text;
  }

  /** Ask for JSON; tolerant of prose or code fences around it. Retries once on parse failure. */
  async json<T>(o: ChatOptions): Promise<T> {
    let text = await this.chat(o);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return extractJson<T>(text);
      } catch (err) {
        if (attempt === 1) throw err;
        text = await this.chat({ ...o, purpose: `${o.purpose} (retry: invalid JSON)`, user: `${o.user}\n\nYour previous reply was not valid JSON. Reply with ONLY the JSON object.` });
      }
    }
    throw new Error('unreachable');
  }
}

export function stripThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
}

export function extractJson<T>(text: string): T {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error(`No JSON object in model reply: ${text.slice(0, 200)}`);
  return JSON.parse(candidate.slice(start, end + 1)) as T;
}

/** First fenced code block (optionally of a given language). */
export function extractCode(text: string, lang = '(?:js|javascript|mjs)?'): string | null {
  const m = text.match(new RegExp('```' + lang + '\\s*\\n([\\s\\S]*?)```'));
  return m ? m[1].trim() + '\n' : null;
}

/**
 * Hedged request: start one attempt; if it has not produced a usable result after `delayMs`
 * (or it fails early), start a second in parallel. The first usable result wins and the other
 * is aborted. `attempt` returns null when its result is unusable. Resolves null if both are.
 */
export function hedged<T>(attempt: (signal: AbortSignal, lane: 1 | 2) => Promise<T | null>, delayMs: number): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const controllers: AbortController[] = [];
    let started = 0, running = 0, done = false;
    let lastError: unknown;
    const settle = (fn: () => void) => { if (done) return; done = true; clearTimeout(timer); controllers.forEach((c) => c.abort()); fn(); };
    const afterLane = () => {
      if (started < 2) start();                       // lane 1 ended badly before the hedge: hedge now
      else if (running === 0) settle(() => (lastError ? reject(lastError) : resolve(null)));
    };
    const start = () => {
      if (done || started >= 2) return;
      const lane = (++started) as 1 | 2;
      running++;
      const c = new AbortController();
      controllers.push(c);
      attempt(c.signal, lane).then(
        (v) => { running--; if (v !== null) settle(() => resolve(v)); else afterLane(); },
        (err) => { running--; if (!c.signal.aborted) lastError = err; afterLane(); },
      );
    };
    const timer = setTimeout(start, delayMs);
    start();
  });
}
