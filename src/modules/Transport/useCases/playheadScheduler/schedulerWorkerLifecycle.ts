import { logger } from '#/infra/logger/appLogger';

import { panicYeastRuntime } from '../transportControls/panicYeastRuntime';

import { schedulerSession } from './schedulerSession';
import { type SchedulerRuntime } from './schedulerSessionContext';
import { emitSchedulerTick } from './schedulerTickEmissions';
import { schedulerTickPlanning } from './schedulerTickPlanning';
import { schedulerTimingDiagnostics } from './schedulerTimingDiagnostics';

type SchedulerWorkerTick = {
    type: 'tick';
    generation: number;
    sequence: number;
    scheduledAtMs: number;
    sentAtMs: number;
};

// Window and Worker timestamps share the High Resolution Time monotonic clock,
// but browser privacy quantization can round two adjacent reads differently.
// One millisecond is well below the scheduler grain while still rejecting
// genuinely future-dated messages.
const CLOCK_PRECISION_TOLERANCE_MS = 1;

function highResolutionEpochMs(): number {
    return performance.timeOrigin + performance.now();
}

function isTickRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function isSafePositiveTickInt(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isFiniteTickTime(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function hasTickTimestamps(value: Record<string, unknown>, receivedAtMs: number): boolean {
    if (!isFiniteTickTime(value.scheduledAtMs)) {
        return false;
    }
    if (!isFiniteTickTime(value.sentAtMs)) {
        return false;
    }
    return value.sentAtMs >= value.scheduledAtMs && value.sentAtMs <= receivedAtMs + CLOCK_PRECISION_TOLERANCE_MS;
}

function isSchedulerWorkerTick(value: unknown, receivedAtMs: number): value is SchedulerWorkerTick {
    if (!isTickRecord(value)) {
        return false;
    }
    if (value.type !== 'tick') {
        return false;
    }
    if (!isSafePositiveTickInt(value.generation)) {
        return false;
    }
    if (!isSafePositiveTickInt(value.sequence)) {
        return false;
    }
    return hasTickTimestamps(value, receivedAtMs);
}

export function createSchedulerWorkerLifecycle(runtime: SchedulerRuntime): {
    tick: (initial?: boolean) => Promise<void>;
    startWorker: () => void;
} {
    async function tick(initial = false): Promise<void> {
        // Second line of defence, not the primary filter: `worker.onmessage`
        // already drops a message whose generation is not the live one, so on
        // the message path this is unreachable. It covers the gap between that
        // check and this body — a retirement landing in between, or any future
        // caller that reaches `tick` without going through `onmessage`. Bail
        // before touching `tickInFlight`, because the flag then belongs to
        // whichever session is live: `runTick` bails on the same generation
        // check, and the `finally` below refuses to release a flag owned by
        // another generation, so a claim made here would stay stuck true and
        // every tick of the live session would be skipped at the in-flight
        // guard — the playhead freezes while the transport still reads playing.
        if (schedulerSession.generation !== runtime.schedulerGeneration) {
            return;
        }
        // A prior tick is still awaiting its scheduling work (the Yeast Worker
        // round-trip in particular). Starting now would let two ticks mutate the
        // shared session mutables across one another's awaits. Skip this worker
        // tick; the in-flight tick already advances the playhead and the next
        // worker message resumes steady scheduling once it resolves.
        if (schedulerSession.tickInFlight) {
            schedulerTimingDiagnostics.recordTickSkipped();
            return;
        }
        schedulerSession.tickInFlight = true;
        const tickStartedAtMs = highResolutionEpochMs();
        try {
            const planned = schedulerTickPlanning.begin(runtime, initial);
            if (planned !== null) {
                if (planned.rackDiscontinuity) {
                    await panicYeastRuntime();
                    if (!runtime.cancellation.isCurrent()) {
                        return;
                    }
                }
                schedulerTickPlanning.complete(planned);
                await emitSchedulerTick(runtime, planned);
            }
        } finally {
            if (schedulerSession.generation === runtime.schedulerGeneration) {
                runtime.lastTickSettledAtMs = highResolutionEpochMs();
                const tickDurationMs = runtime.lastTickSettledAtMs - tickStartedAtMs;
                runtime.lastTickOverran = tickDurationMs > runtime.grainMs;
                schedulerTimingDiagnostics.recordTickSettled(tickDurationMs);
                schedulerSession.tickInFlight = false;
            }
        }
    }

    function startWorker(): void {
        if (!runtime.cancellation.isCurrent()) {
            return;
        }
        let worker = schedulerSession.worker;
        if (!worker) {
            worker = new Worker(new URL('../../workers/schedulerWorker.ts', import.meta.url), {
                type: 'module',
            });
            schedulerSession.worker = worker;
        }
        worker.onmessage = (event: MessageEvent) => {
            const receivedAtMs = highResolutionEpochMs();
            const message: unknown = event.data;
            if (
                !isSchedulerWorkerTick(message, receivedAtMs) ||
                message.generation !== runtime.schedulerGeneration ||
                schedulerSession.generation !== runtime.schedulerGeneration
            ) {
                return;
            }
            schedulerTimingDiagnostics.recordTickMessage(
                message.sequence,
                message.scheduledAtMs,
                message.sentAtMs,
                receivedAtMs
            );
            // After a tick that ran longer than the grain, every message the
            // Worker sent before that tick settled was queued behind it, and is
            // dropped: running a full tick for each, back to back, never lets
            // the main thread back to the event loop once per-tick work exceeds
            // the grain (#6823). The cost under overload is that the catch-up
            // tick starts at the first Worker message after settlement, up to
            // one grain later than running a queued message at once; that idle
            // gap is what returns the thread to the event loop. After a tick
            // inside the grain, every message is admitted.
            if (runtime.lastTickOverran && message.sentAtMs < runtime.lastTickSettledAtMs) {
                schedulerTimingDiagnostics.recordTickSkippedBehindOverrun();
                return;
            }
            tick().catch((error: unknown) => {
                logger.error(new Error('Transport scheduler tick failed', { cause: error }));
            });
        };
        worker.postMessage({ type: 'start', interval: runtime.grainMs, generation: runtime.schedulerGeneration });
    }

    return { tick, startWorker };
}
