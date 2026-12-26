import { type CapturedOfflineInstrument } from '../../engine/audioDeviceRuntimeSink';
import { createExportError } from '../../errors/ExportError';
import { type Device } from '../../models/TrackViewTypes';

import { invokeOfflineInstrumentSetup } from './invokeOfflineInstrumentSetup';

/** How long one device's offline setup may run before it is abandoned. */
const OFFLINE_INSTRUMENT_SETUP_TIMEOUT_MS = 30_000;

export type RunOfflineInstrumentSetupInput = {
    prepare?: CapturedOfflineInstrument;
    refuseFailure?: boolean;
    device: Device;
    port: MessagePort;
    applyPatch?: (patch: Record<string, unknown>) => void;
    /** The chain's injected logger, so a swallowed failure is still reported. */
    logger: { warn: (message: string) => void };
    /**
     * The render's cancellation signal, when this chain belongs to a render
     * that owns user cancellation (#4440). `undefined` for callers that do not
     * (the freeze path): they keep the deadline-only backstop.
     */
    signal?: AbortSignal;
};

function exportCancelled(): Error {
    return createExportError('Export cancelled');
}

/**
 * Run a device's offline setup under a deadline. Degradable callers retain the
 * device on setup failure; musician exports refuse failed audible Faust devices.
 *
 * Both halves are load-bearing.
 *
 * The deadline exists because nothing below here was cancellable: the sample fetch
 * is a bare `await`, `renderWithTimeout` only guards `startRendering` much later,
 * and `renderOffline` releases the render lock in a `finally`. A response that
 * never settles therefore never released the lock, and every subsequent export —
 * mixdown or stems, both take the same lock — failed with "an export is already in
 * progress" until the app was reloaded. A stalled network now ends the load
 * instead of bricking exporting.
 *
 * The deadline remains a backstop; cancellation is the `signal` (#4440). A render
 * that owns user cancellation — mixdown or stems, via
 * `beginExportCancellationScope` — threads its scope's signal in here, and
 * Cancel aborts an in-flight fetch at the moment it fires: before the setup
 * starts (no new work), while it pends (the fetch's own signal aborts), or after
 * it resolves (the late result is discarded). Cancellation then propagates as
 * `Export cancelled` rather than degrading the device, so the render never
 * reports success over work the user stopped. Callers without a signal — the
 * freeze path — keep the deadline-only behaviour this function always had.
 *
 * The catch exists because throwing here is worse than failing. The call site is
 * inside the chain's device-creation `try`, so an exception is caught there,
 * logged, and the device is skipped with a `continue`. Its entry — and with it
 * `instrumentControls` — never reaches the caller, and `scheduleTrackClips` reads
 * that absence as "this track has no instrument" and falls through to
 * `getSynthParamsFromDevices`, whose builtin default is a sawtooth at 0.3 gain.
 * An orchestral part then bounces as a synth lead while the export reports
 * success. Degrading to an unconfigured-but-present node means the track renders
 * silent instead, which is a symptom a user reports rather than one they ship.
 * Silence is recoverable; a plausible wrong instrument is not.
 *
 * Do not read that catch as Levain's live failure path — it is not, and assuming
 * so will mislead you. `prepareOfflineLevain` delegates to `autoLoadLevainSamples`,
 * which catches its own load failures, records them on the device's panel and
 * resolves normally; a broken Levain manifest therefore never reaches here. This
 * catch is defence in depth for the seam itself: the next device type wired onto
 * `prepareOfflineInstrument` gets the guarantee without having to rediscover why
 * it is needed. `buildDeviceChainOfflineInstrumentSetup.spec.ts` pins it with a
 * sink that rejects outright.
 */
export async function runOfflineInstrumentSetup({
    device,
    port,
    applyPatch,
    logger,
    prepare,
    signal,
    refuseFailure,
}: RunOfflineInstrumentSetupInput): Promise<void> {
    // An already-cancelled render starts no new work — not even a setup that
    // would resolve instantly, because the render's answer is already decided.
    if (signal?.aborted) {
        throw exportCancelled();
    }
    const controller = new AbortController();
    const deadline = setTimeout(() => {
        controller.abort();
    }, OFFLINE_INSTRUMENT_SETUP_TIMEOUT_MS);
    // The caller's cancellation aborts the same controller the deadline uses,
    // keeping the deadline independent: whichever fires first wins, and a
    // caller signal that never fires leaves the deadline exactly as it was.
    function callerAborts(): void {
        controller.abort();
    }
    signal?.addEventListener('abort', callerAborts);
    try {
        await invokeOfflineInstrumentSetup({ device, port, applyPatch, prepare }, controller.signal);
        // A setup that raced the cancellation button across its last await
        // must not count: its result belongs to a render that no longer wants
        // one, and letting it through would schedule and render a stem the
        // user watched stop.
        if (signal?.aborted) {
            throw exportCancelled();
        }
    } catch (error) {
        // Cancellation is not a setup failure. It propagates so the render
        // unwinds, the lock releases, and the dialog reports the cancel —
        // degrading the device to silence here would let the render continue
        // to a success it should never report.
        if (signal?.aborted) {
            throw exportCancelled();
        }
        if (refuseFailure) {
            throw error;
        }
        // Deliberately swallowed for degradable callers: the node stays in the chain.
        logger.warn(
            `Offline setup failed for ${device.type} (${device.id}); it will render silent rather than be replaced: ${String(error)}`
        );
    } finally {
        signal?.removeEventListener('abort', callerAborts);
        clearTimeout(deadline);
    }
}
