import { type AdmitOfflineFaustNotes, type OfflineFaustNote } from '#/infra/audioWorklet/offlineFaustMessages';
import { requestWorkletReady } from '#/infra/audioWorklet/requestWorkletReady';

import { offlineFaustNotePlans } from './offlineFaustNotePlans';
import { resolveOfflineSuspendPoint } from './resolveOfflineSuspendPoint';

export function createOfflineFaustNotePlan(ctx: OfflineAudioContext, node: AudioWorkletNode) {
    let notes: OfflineFaustNote[] = [];
    let accepting = true;
    const lifetime = new AbortController();
    const { promise: runtimeFailure, reject } = Promise.withResolvers<never>();
    const onProcessorError = (): void => {
        reject(new Error('Faust offline processor failed'));
    };
    // An error can arrive during graph construction, before renderInSegments observes it.
    void runtimeFailure.catch(() => undefined);
    node.addEventListener('processorerror', onProcessorError);

    async function admit(signal: AbortSignal): Promise<void> {
        accepting = false;
        const request: AdmitOfflineFaustNotes = {
            type: 'admit-offline-faust-notes',
            renderFrames: ctx.length,
            notes: notes.sort((left, right) => left.frame - right.frame),
        };
        notes = [];
        const stopped = AbortSignal.any([signal, lifetime.signal]);
        await Promise.race([
            requestWorkletReady(node, request, 'Faust offline note admission', stopped),
            runtimeFailure,
        ]);
    }

    return {
        runtimeFailure,
        schedule(note: Omit<OfflineFaustNote, 'frame'>, time = 0): void {
            if (!accepting) {
                throw new Error('Faust offline note plan is closed');
            }
            const { frame } = resolveOfflineSuspendPoint(time, ctx.sampleRate);
            if (frame >= ctx.length) {
                return;
            }

            if (notes.length === 0) {
                let plans = offlineFaustNotePlans.get(ctx);
                if (plans === undefined) {
                    plans = new Map();
                    offlineFaustNotePlans.set(ctx, plans);
                }
                plans.set(node, admit);
            }
            notes.push({ ...note, frame });
        },
        dispose(): void {
            accepting = false;
            notes = [];
            offlineFaustNotePlans.get(ctx)?.delete(node);
            lifetime.abort(new Error('Faust offline node was disposed'));
            node.removeEventListener('processorerror', onProcessorError);
        },
    };
}
