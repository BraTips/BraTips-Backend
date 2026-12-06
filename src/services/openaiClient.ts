import { env } from '../config/env';

export type JsonSchemaCall = {
  model?: string;
  system: string;
  user: unknown;
  schemaName: string;
  schema: Record<string, unknown>;
  timeoutMs?: number;
};

export type JsonSchemaResult<T> = { data: T; model: string; usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number } };

let lastError: { message: string; at: Date } | null = null;
export function lastOpenAIError() { return lastError; }
export function openAIConfigured() { return Boolean(env.OPENAI_API_KEY); }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Calls the OpenAI Responses API with a strict JSON schema and returns the parsed object.
 * Retries 429/5xx responses with backoff. The API key is read only from the backend environment.
 */
export async function callJsonSchema<T>(input: JsonSchemaCall): Promise<JsonSchemaResult<T>> {
  const key = env.OPENAI_API_KEY;
  if (!key) throw new Error('OPENAI_API_KEY is not configured.');
  const model = input.model || env.OPENAI_MODEL;
  const body = JSON.stringify({
    model,
    input: [
      { role: 'system', content: input.system },
      { role: 'user', content: typeof input.user === 'string' ? input.user : JSON.stringify(input.user) }
    ],
    text: { format: { type: 'json_schema', name: input.schemaName, schema: input.schema, strict: true } }
  });

  let attempt = 0;
  while (true) {
    attempt++;
    try {
      const response = await fetch('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(input.timeoutMs ?? 90000)
      });
      if ((response.status === 429 || response.status >= 500) && attempt < 4) {
        const retryAfter = Number(response.headers.get('retry-after'));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1500 * 2 ** (attempt - 1));
        continue;
      }
      const json: any = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(json?.error?.message || `OpenAI request failed (${response.status})`);
      const text = json.output_text
        || json.output?.flatMap((x: any) => x.content || []).find((x: any) => x.type === 'output_text')?.text;
      if (!text) {
        const refusal = json.output?.flatMap((x: any) => x.content || []).find((x: any) => x.type === 'refusal')?.refusal;
        throw new Error(refusal ? `OpenAI refused: ${refusal}` : 'OpenAI returned no output text.');
      }
      return { data: JSON.parse(text) as T, model: json.model || model, usage: json.usage };
    } catch (error: any) {
      const transient = error?.name === 'TimeoutError' || error?.name === 'AbortError' || /fetch failed|ECONNRESET/i.test(String(error?.message));
      if (transient && attempt < 3) { await sleep(1500 * attempt); continue; }
      lastError = { message: String(error?.message || error), at: new Date() };
      throw error;
    }
  }
}

/** Runs async work over items with a fixed number of workers. */
export async function mapPool<T, R>(items: T[], concurrency: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (next < items.length) { const i = next++; results[i] = await fn(items[i], i); }
  });
  await Promise.all(workers);
  return results;
}
