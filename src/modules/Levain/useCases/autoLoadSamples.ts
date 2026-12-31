import { logger } from '#/infra/logger/appLogger';

import { type LevainLoadProgress } from '../models/LevainBankSummary';
import { type MicPositionType } from '../models/LevainPatch';
import { configuredLevainZoneTableBuilder } from '../ports/configureLevainZoneTableBuilder';
import { WEB_LOD } from '../repositories/sampleLoader/helpers';
import { loadInstrumentFromManifest } from '../repositories/sampleLoader/loadInstrumentFromManifest';
import { resolveSampleBasePath } from '../repositories/sampleLoader/resolveSampleBasePath';
import { isSharedBankOwnerEndedError } from '../repositories/sampleLoader/sharedBankOwnerEnded';
import { setSampleLoadError, setSampleLoadProgress } from '../stores/levainStore';

/** Each device's pending clear of a finished load's progress, so that the next load can cancel it. */
const pendingProgressClears = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * A device that followed another device's upload of the same bank is failed by
 * the worklet when that device's load ends (its processor disposed, its load
 * aborted), though it is healthy and still wanted. It loads again, becoming the
 * uploader or following another one; each repeat needs another owner to end,
 * and a load of its own that was aborted stops here.
 */
async function loadAgainWhileOrphaned<Bank>(load: () => Promise<Bank>, signal?: AbortSignal): Promise<Bank> {
    while (true) {
        try {
            return await load();
        } catch (error) {
            if (signal?.aborted || !isSharedBankOwnerEndedError(error)) {
                throw error;
            }
        }
    }
}

/**
 * Load levain samples for a specific instrument into the worklet node.
 * Stages the replacement transactionally and keeps the sounding bank intact
 * until the worklet acknowledges a successful commit.
 *
 * `instrumentId` is required — callers must pass the instrument from the active
 * patch. A silent default would eagerly load one instrument on every Levain node
 * construction regardless of which instrument the user had selected, racing the
 * patch-driven reload that registration triggers.
 *
 * `signal` lets the caller cancel a load that a newer load for the same device
 * has superseded. When aborted, this function cancels the staged replacement
 * without changing the committed bank or claiming completion, so the
 * last-started load — not the last-finishing one — owns engine state and UI.
 *
 * Returns the committed bank's engine-indexed playable mic positions whenever
 * `loadInstrumentFromManifest` resolved a bank — including when `signal` has
 * since become aborted, because that resolution only happens after the
 * worklet's `sampleBankLoaded` handshake message, i.e. the engine already
 * committed the bank before this function can observe the abort. Returns
 * `null` only when no bank was ever committed (aborted before the handshake
 * settled, or the loader resolved no bank). This function never writes
 * `loadedMicPositions` itself: an offline render also drives this loader with
 * the live device's id and an offline render node's port, and writing the
 * store here would let an export or freeze clear or overwrite the live
 * panel's rows. Only the live route (`loadSamplesForInstrument`) owns that
 * store field, using the return value — recording the commitment for every
 * resolved bank, but writing the store only when its own load was not
 * superseded.
 */
export async function autoLoadLevainSamples(
    deviceId: string,
    nodePort: MessagePort,
    instrumentId: string,
    signal?: AbortSignal,
    onDecodedProgress?: (progress: LevainLoadProgress) => void
): Promise<readonly (MicPositionType | null)[] | null> {
    // The repository owns the desktop IPC: on desktop it resolves the bundled
    // resource directory (massive sample banks straight from OS resources); on
    // web it returns the public sample path.
    const manifestBase = await resolveSampleBasePath(instrumentId);

    // A newer load may have superseded this one while the resource path
    // resolved. Bail before touching the UI so we don't clobber its state.
    if (signal?.aborted) {
        return null;
    }

    const manifestUrl = `${manifestBase}/manifest.json`;

    // A load that already finished was never aborted, so its delayed clear would otherwise wipe this one's progress.
    clearTimeout(pendingProgressClears.get(deviceId));
    setSampleLoadProgress(deviceId, 0.01);

    let bank: Awaited<ReturnType<typeof loadInstrumentFromManifest>>;
    try {
        bank = await loadAgainWhileOrphaned(
            () =>
                loadInstrumentFromManifest({
                    manifestUrl,
                    basePath: manifestBase,
                    expectedInstrumentId: instrumentId,
                    nodePort,
                    buildZoneTables: configuredLevainZoneTableBuilder.build,
                    velocityFallback: true,
                    lod: WEB_LOD,
                    onProgress: (progress) => {
                        if (signal?.aborted) {
                            return;
                        }
                        if (typeof progress === 'number') {
                            setSampleLoadProgress(deviceId, progress);
                        }
                        onDecodedProgress?.(progress);
                    },
                    onBankSummary: (summary) => onDecodedProgress?.({ type: 'bank', summary }),
                    signal,
                }),
            signal
        );
    } catch (error) {
        // A superseding load aborted this one; it owns the UI now, stay silent.
        if (signal?.aborted) {
            return null;
        }
        logger.warn(`[Levain] Failed to load samples for ${instrumentId}:`, error);
        // Fallback sine tone will continue to work. Surface the failure instead
        // of flashing a synthetic 100% then "Ready".
        setSampleLoadError(deviceId, error instanceof Error ? error.message : 'Sample load failed');
        throw error;
    }

    // Completed but superseded — don't claim 100%/Ready over the newer load's
    // progress UI. The bank itself is already committed in the engine (the
    // handshake above only resolves after `sampleBankLoaded`), so the caller
    // still needs its names below to restore them if the superseding load
    // goes on to fail.
    if (!signal?.aborted) {
        setSampleLoadProgress(deviceId, 1.0);
        const pendingClear = setTimeout(() => {
            if (signal?.aborted) {
                return;
            }
            setSampleLoadProgress(deviceId, null);
        }, 300);
        pendingProgressClears.set(deviceId, pendingClear);
    }

    return bank ? bank.micPositions : null;
}
