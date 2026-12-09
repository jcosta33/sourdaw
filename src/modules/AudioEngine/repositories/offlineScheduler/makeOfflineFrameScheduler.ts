/**
 * One scheduler owns main-thread writes to each offline context. Browsers
 * reject a second suspend on the same render quantum. Without this shared
 * scheduler, the rejection would run one write immediately, ahead of its
 * intended frame.
 */

import { resolveOfflineSuspendPoint } from './resolveOfflineSuspendPoint';

export type ScheduleCall = (time: number | undefined, call: () => void) => void;

/**
 * The one scheduler per `OfflineAudioContext`, for the context's whole
 * lifetime. Weak so a finished render's context is collectable.
 *
 * Deliberately unreachable except through the factory below: that is what makes
 * the one-suspend-per-quantum rule structural rather than conventional.
 */
const schedulersByContext = new WeakMap<OfflineAudioContext, ScheduleCall>();

/**
 * Batch every write due on the same render quantum. Register the suspend
 * using the snapped request time to keep a write inside a partial final
 * block from being rejected as past the end.
 */
export function makeOfflineFrameScheduler(ctx: OfflineAudioContext): ScheduleCall {
    const existing = schedulersByContext.get(ctx);
    if (existing) {
        return existing;
    }

    const schedule = buildOfflineFrameScheduler(ctx);
    schedulersByContext.set(ctx, schedule);
    return schedule;
}

function buildOfflineFrameScheduler(ctx: OfflineAudioContext): ScheduleCall {
    const { sampleRate } = ctx;
    // The batch key is the render-quantum frame the context rounds its suspend
    // up to, so every call due inside one quantum shares one suspend and the
    // context never sees a duplicate (which it rejects with InvalidStateError).
    const callsByFrame = new Map<number, (() => void)[]>();

    return (time, call) => {
        if (time === undefined || time <= ctx.currentTime) {
            call();
            return;
        }

        const { time: suspendTime, frame: suspendFrame } = resolveOfflineSuspendPoint(time, sampleRate);

        const existing = callsByFrame.get(suspendFrame);
        if (existing) {
            // A suspend for this quantum is already registered — just append.
            existing.push(call);
            return;
        }

        const calls: (() => void)[] = [call];
        callsByFrame.set(suspendFrame, calls);

        // Exactly-once settlement. The frame's calls run once, on the first
        // settlement that reaches them — a resolved suspend, a rejected suspend
        // (the frame was already past when it was registered, so firing now is a
        // best-effort fallback rather than dropping the calls), or a synchronous
        // throw from `suspend()`. Nothing that settles afterwards re-runs them:
        // `resume()` used to ride the same promise chain, so a resume rejection
        // after a successful suspend arrived back here as a rejection, and a
        // queued callback that threw arrived the same way.
        let ran = false;

        function fire(): void {
            if (ran) {
                return;
            }
            ran = true;
            // Drop the frame before its calls run: one queued from inside a
            // callback is a new batch, not a late append to a settled one.
            callsByFrame.delete(suspendFrame);
            try {
                runCalls(calls);
            } catch {
                // A queued callback's exception is dropped here rather than left
                // to become an unhandled rejection on the settle chain; the frame
                // has already run and must not run again.
            } finally {
                // A throwing callback must not leave the render suspended forever.
                void ctx.resume().catch(() => undefined);
            }
        }

        try {
            // Raw frame, not the quantised key: the context rounds it up itself.
            void ctx.suspend(suspendTime).then(
                () => {
                    fire();
                },
                () => {
                    // suspend() rejects (rather than throws) when the frame is
                    // already in the past by the time it is registered. Fire this
                    // frame's calls immediately as a best-effort fallback rather
                    // than dropping the notes or leaving an unhandled rejection.
                    fire();
                }
            );
        } catch {
            // Some implementations throw synchronously instead of rejecting.
            fire();
        }
    };
}

/** Invoke every queued callback for a frame, in registration order. */
function runCalls(calls: (() => void)[]): void {
    for (const queued of calls) {
        queued();
    }
}
