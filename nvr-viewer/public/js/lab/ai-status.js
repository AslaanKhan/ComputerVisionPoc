// What the lab's AI is doing right now, in one line, for the watch tiles, the replay page and the panel: a
// lab whose detector stopped answering must not go on saying "running". Plain arithmetic, no browser needed.

export const SLOW_ANSWER_MS = 5000; // a request open this long: the AI is not answering (normal: well under 1.5 s)

/**
 * @param {{ state: string, note?: string, health?: { state: string, backend: string, serviceUp: boolean | null,
 *   reason: string, waitingMs: number, restarts: number } | null }} vision the lab core's info().vision
 * @returns {{ level: 'loading' | 'ok' | 'degraded' | 'down', text: string }}
 *   ok: answering as it should; degraded: answering, but not as it should (WebGPU standing in for the
 *   TensorRT service); down: not answering (being restarted, or a request waiting too long)
 */
export function aiStatus(vision) {
  if (vision.state === 'loading') return { level: 'loading', text: 'loading object identification' };
  if (vision.state === 'failed') return { level: 'down', text: vision.note || 'object identification not available' };
  const h = vision.health;
  if (!h) return { level: 'ok', text: '' };
  if (h.state === 'restarting') return { level: 'down', text: `AI stopped answering; restarting it (${h.reason})` };
  if (h.waitingMs >= SLOW_ANSWER_MS) return { level: 'down', text: `no answer from the AI for ${Math.round(h.waitingMs / 1000)} s` };
  if (h.backend === 'webgpu' && h.serviceUp === false) return { level: 'degraded', text: 'AI service unreachable, retrying; using WebGPU' };
  if (h.backend === 'webgpu') return { level: 'ok', text: 'using WebGPU' };
  if (h.backend === 'mixed') return { level: 'ok', text: 'TensorRT service, some looks on WebGPU' };
  if (h.backend === 'tensorrt') return { level: 'ok', text: 'TensorRT service' };
  return { level: 'ok', text: '' };
}
