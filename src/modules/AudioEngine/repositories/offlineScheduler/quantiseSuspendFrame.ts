/**
 * The render-quantum frame `OfflineAudioContext.suspend(when)` actually
 * suspends at.
 *
 * Blink rounds the requested time UP to the render quantum: it computes
 * `frame = when * sampleRate()` and then `RoundUpToMultiple(frame, 128)`.
 * Rounding down would land on the preceding render-quantum boundary (23936 for
 * a request of 24000 at 48 kHz), not on the immediately preceding frame. (MDN
 * describes the direction wrongly too.)
 *
 * The offline frame scheduler keys its batches on this frame so two calls that
 * land inside one quantum register a single suspend. A second suspend for an
 * already-scheduled quantum frame is rejected with InvalidStateError, so the
 * scheduler must never register more than one per quantum.
 */

export const RENDER_QUANTUM_FRAMES = 128;

export function quantiseSuspendFrame(frame: number): number {
    return Math.ceil(frame / RENDER_QUANTUM_FRAMES) * RENDER_QUANTUM_FRAMES;
}
