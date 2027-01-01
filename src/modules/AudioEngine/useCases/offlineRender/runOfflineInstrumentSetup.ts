import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';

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
    trackLabel: string;
    onWarning?: (message: string) => void;
    /**
     * The render's cancellation signal, when this chain belongs to a render
     * that owns user cancellation. `undefined` for callers that do not
     * (the freeze path): they keep the deadline-only backstop.
     */
    signal?: AbortSignal;
};

function exportCancelled(): Error {
    return createExportError('Export cancelled');
}

function reportOfflineSetupFailure(
    error: unknown,
    input: Pick<RunOfflineInstrumentSetupInput, 'device' | 'logger' | 'trackLabel' | 'onWarning'>
): void {
    const { device, logger, trackLabel, onWarning } = input;
    // Deliberately swallowed for degradable callers: the node stays in the chain.
    logger.warn(
        `Offline setup failed for ${device.type} (${device.id}); it will render silent rather than be replaced: ${String(error)}`
    );
    if (device.type !== DEVICE_TYPE_IDS.levain) {
        return;
    }
    const detail = error instanceof Error ? error.message : String(error);
    onWarning?.(
        `Track "${trackLabel}" could not render device "${device.name}" (${device.type}): ${detail}. ` +
            'The device renders silent in the export.'
    );
}

/**
 * Run a device's offline setup under a deadline. Degradable callers retain the
 * device on setup failure; musician exports refuse failed audible Faust devices.
 *
 * Both halves are load-bearing.
 *
 * The deadline exists because the sample fetch is a bare `await` and the render
 * lock is released in a `finally`: a response that never settles never released
 * the lock, and every later export — mixdown or stems, both take the same lock —
 * failed with "an export is already in progress" until the app was reloaded.
 *
 * The deadline remains a backstop; cancellation is the `signal`. A render that
 * owns user cancellation — mixdown or stems, via `beginExportCancellationScope`
 * — threads its scope's signal in here, and Cancel aborts an in-flight fetch at
 * the moment it fires: before the setup starts (no new work), while it pends
 * (the fetch's own signal aborts), or after it resolves (the late result is
 * discarded). Cancellation then propagates as `Export cancelled` rather than
 * degrading the device, so the render never reports success over work the user
 * stopped. Callers without a signal keep the deadline-only behaviour.
 *
 * The catch exists because throwing here is worse than failing. The call site is
 * inside the chain's device-creation `try`, so an exception is caught there,
 * logged, and the device is skipped with a `continue`. Its entry — and with it
 * `instrumentControls` — never reaches the caller, and `scheduleTrackClips`
 * reads that absence as "this track has no instrument" and falls through to
 * `getSynthParamsFromDevices`, whose builtin default is a sawtooth at 0.3 gain.
 * An orchestral part then bounces as a synth lead while the export reports
 * success. Degrading to an unconfigured-but-present node means the track renders
 * silent instead, which is a symptom a user reports rather than one they ship.
 * Silence is recoverable; a plausible wrong instrument is not.
 *
 * The caller can surface the degraded device to the musician.
 */
export async function runOfflineInstrumentSetup({
    device,
    port,
    applyPatch,
    logger,
    trackLabel,
    onWarning,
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
        reportOfflineSetupFailure(error, { device, logger, trackLabel, onWarning });
    } finally {
        signal?.removeEventListener('abort', callerAborts);
        clearTimeout(deadline);
    }
}
