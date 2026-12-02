/**
 * Screenshot analysis with Claude: the trader's H1 / M1 chart screenshots + one of two
 * system prompts (Entry Limit or Entry Stop). Shared by the Node server and the static
 * page, so the client (an Anthropic SDK instance) is passed in.
 */
import { LIMIT_PROMPT, STOP_PROMPT } from './prompts.js';

export const MODEL = 'claude-opus-5-5';
export const MODES = {
  limit: { label: 'Entry Limit', prompt: LIMIT_PROMPT },
  stop: { label: 'Entry Stop', prompt: STOP_PROMPT },
};
export const TIMEFRAMES = ['H1', 'M1'];
const MEDIA = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const MAX_B64 = 6.5e6; // ~5 MB decoded, the API's per-image limit

/** Throws a user-facing error when the request is malformed. */
export function validate(mode, images) {
  if (!MODES[mode]) throw new Error('Mode harus "limit" atau "stop"');
  if (!Array.isArray(images) || images.length < 1 || images.length > 2) throw new Error('Kirim 1 atau 2 screenshot');
  for (const img of images) {
    if (!TIMEFRAMES.includes(img?.tf)) throw new Error('Timeframe screenshot harus H1 atau M1');
    if (!MEDIA.includes(img.mediaType)) throw new Error('Format gambar harus PNG, JPG, WEBP atau GIF');
    if (typeof img.data !== 'string' || !img.data.length || img.data.length > MAX_B64) throw new Error(`Screenshot ${img.tf} terlalu besar (maks ±5 MB)`);
  }
}

export function buildParams(mode, images) {
  const content = [];
  images.forEach((img, i) => {
    content.push({ type: 'text', text: `Screenshot ${i + 1} — timeframe ${img.tf}:` });
    content.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } });
  });
  content.push({ type: 'text', text: `Analisa screenshot chart di atas (${images.map(i => i.tf).join(' dan ')}) sesuai instruksi dan format output wajib.` });
  return {
    model: MODEL,
    max_tokens: 64000,
    system: [{ type: 'text', text: MODES[mode].prompt, cache_control: { type: 'ephemeral' } }],
    thinking: { type: 'adaptive' },
    output_config: { effort: 'high' },
    // if Opus declines on a safety classifier, the API re-runs the request on a fallback model
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    messages: [{ role: 'user', content }],
  };
}

/**
 * Streams the analysis text through onText(chunk). Resolves with the final stop info.
 * @param client an Anthropic SDK client (Node or browser)
 * @param opts.signal AbortSignal to cancel the request
 */
export async function streamAnalysis(client, mode, images, onText, opts = {}) {
  validate(mode, images);
  const stream = client.beta.messages.stream(buildParams(mode, images), { signal: opts.signal });
  for await (const event of stream) {
    if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') onText(event.delta.text);
  }
  const final = await stream.finalMessage();
  return {
    model: final.model,
    stopReason: final.stop_reason,
    refusal: final.stop_reason === 'refusal' ? (final.stop_details?.explanation || final.stop_details?.category || 'ditolak') : null,
    usage: { input: final.usage?.input_tokens, output: final.usage?.output_tokens },
  };
}

/** Indonesian message for an API failure (error classes come from the SDK module passed in). */
export function describeError(Anthropic, e) {
  if (e instanceof Anthropic.AuthenticationError) return 'API key Anthropic tidak valid — cek lagi di pengaturan.';
  if (e instanceof Anthropic.PermissionDeniedError) return 'API key tidak punya akses ke model ini.';
  if (e instanceof Anthropic.RateLimitError) return 'Kena batas pemakaian API — tunggu sebentar lalu coba lagi.';
  if (e instanceof Anthropic.BadRequestError) return `Permintaan ditolak API: ${e.message}`;
  if (e instanceof Anthropic.APIConnectionError) return 'Tidak bisa terhubung ke API Anthropic — cek koneksi internet.';
  if (e instanceof Anthropic.APIError) return `Error API ${e.status ?? ''}: ${e.message}`;
  return e?.message || String(e);
}
