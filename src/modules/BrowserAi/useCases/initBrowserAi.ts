/**
 * Use case: Initialize the BrowserAi module on app startup.
 *
 * Called once from bootstrap. Responsibilities:
 * 1. Detect browser platform capabilities (cold-start probe; no inference measurement)
 * 2. Populate the registry with admitted model entries
 * 3. Check which downloadable models are already cached in OPFS and update status
 * 4. Request persistent storage if browser AI is supported
 */

import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';
import { MODEL_RELEASE_ADMISSION } from '#/infra/release/modelReleaseAdmission';

import { type DdspInstrument, type KokoroModel, type ModelDownloadStatus } from '../models/BrowserModel';
import { DDSP_INSTRUMENT_CATALOG } from '../models/DdspInstrumentCatalog';
import { KOKORO_MODEL_ARTIFACT } from '../models/KokoroArtifactManifest';
import { WebGpuProbeTimeoutError } from '../models/WebGpuProbe';
import { detectCapabilities as detectCapabilitiesRepo } from '../repositories/capabilityDetector';
import { checkDdspInstrumentReady } from '../repositories/checkDdspInstrumentReady';
import { checkVerifiedModel } from '../repositories/checkVerifiedModel';
import { getStorageStatus } from '../repositories/getStorageStatus';
import { requestPersistentStorage } from '../repositories/requestPersistentStorage';
import { withDdspInstrumentLock } from '../repositories/withDdspInstrumentLock';
import {
    beginCapabilityDetection,
    settleCapabilityError,
    settleCapabilityReport,
    settleCapabilityTimedOut,
} from '../stores/capabilityStore';
import { modelRegistryStore } from '../stores/modelRegistryStore';
import { renderQueueStore, markPhraseStale } from '../stores/renderQueueStore';

import { getDdspPhraseId } from './getDdspPhraseId';
import { midiNoteEditSource } from './midiNoteEditSource';

/** Stored so it can be cancelled on re-initialization (e.g. HMR) or in tests. */
let midiStaleSubscription: (() => void) | undefined;
export const KOKORO_MODEL_ENTRY: KokoroModel = {
    id: KOKORO_MODEL_ARTIFACT.id,
    name: 'Kokoro TTS (q8f16)',
    family: 'kokoro',
    sizeBytes: KOKORO_MODEL_ARTIFACT.sizeBytes,
    url: KOKORO_MODEL_ARTIFACT.url,
    license: 'Apache-2.0',
    attribution: 'Kokoro by hexgrad — Apache 2.0',
    nativeSampleRate: 24000,
    status: 'not-downloaded',
    downloadProgress: 0,
    quantization: 'q8',
    sha256: KOKORO_MODEL_ARTIFACT.sha256,
};

export const initBrowserAi = inject({
    logger,
    detectCapabilitiesRepo,
    checkVerifiedModel,
    checkDdspInstrumentReady,
    getStorageStatus,
    requestPersistentStorage,
    withDdspInstrumentLock,
})(
    ({
        logger,
        detectCapabilitiesRepo,
        checkVerifiedModel,
        checkDdspInstrumentReady,
        getStorageStatus,
        requestPersistentStorage,
        withDdspInstrumentLock,
    }) =>
        async function initBrowserAi(): Promise<void> {
            logger.info('[BrowserAi] Initializing…');

            // ── 1. Detect capabilities ──────────────────────────────────────
            // Platform facts only. `measureInference` is deliberately off: the
            // throughput probe renders a full Kokoro phrase, which is not a cost
            // app startup may pay. The tier therefore reads `not-measured` until
            // the AI settings panel runs the measurement.
            const capabilityProbeAttempt = beginCapabilityDetection();
            try {
                const report = await detectCapabilitiesRepo({ forceRefresh: true, measureInference: false });
                settleCapabilityReport(capabilityProbeAttempt, report);
                logger.info(`[BrowserAi] Capability: ${report.capability} / ${report.webGpuTier}`);
            } catch (error) {
                if (error instanceof WebGpuProbeTimeoutError) {
                    settleCapabilityTimedOut(capabilityProbeAttempt);
                    logger.warn('[BrowserAi] Capability detection timed out during startup — capability unknown');
                } else {
                    const message = error instanceof Error ? error.message : String(error);
                    settleCapabilityError(capabilityProbeAttempt, message);
                    logger.warn(`[BrowserAi] Capability detection failed: ${message}`);
                }
                // Non-fatal — continue initialization
            }

            // ── 2. Request persistent storage (prevents OPFS eviction) ────
            try {
                if (!(await requestPersistentStorage())) {
                    logger.debug('[BrowserAi] navigator.storage.persist() not granted — non-fatal');
                }
            } catch {
                logger.debug('[BrowserAi] navigator.storage.persist() not granted — non-fatal');
            }

            // ── 3. Build admitted model entries ────────────────────────────
            const ddspInstruments: DdspInstrument[] = MODEL_RELEASE_ADMISSION.ddsp
                ? await Promise.all(
                      DDSP_INSTRUMENT_CATALOG.map(async (instrument) => {
                          let ready = false;
                          try {
                              ready = await withDdspInstrumentLock(instrument.id, 'shared', async () =>
                                  checkDdspInstrumentReady({
                                      id: instrument.id,
                                      version: instrument.artifactVersion,
                                      artifacts: instrument.artifacts,
                                  })
                              );
                          } catch (error) {
                              logger.warn(
                                  `[BrowserAi] DDSP startup readiness probe failed: ${instrument.id}: ${String(error)}`
                              );
                          }
                          return {
                              ...instrument,
                              status: ready ? ('ready' as const) : ('not-downloaded' as const),
                              downloadProgress: ready ? 1 : 0,
                          };
                      })
                  )
                : [];

            let kokoroModel: KokoroModel | null = null;
            if (MODEL_RELEASE_ADMISSION.kokoro) {
                let kokoroStatus: ModelDownloadStatus;
                try {
                    const verified = await checkVerifiedModel({
                        family: 'kokoro',
                        modelId: KOKORO_MODEL_ENTRY.id,
                        sha256: KOKORO_MODEL_ARTIFACT.sha256,
                        sizeBytes: KOKORO_MODEL_ARTIFACT.sizeBytes,
                    });
                    kokoroStatus = verified ? 'ready' : 'not-downloaded';
                } catch (error) {
                    kokoroStatus = 'error';
                    logger.warn(`[BrowserAi] Kokoro cache probe failed: ${String(error)}`);
                }
                kokoroModel = {
                    ...KOKORO_MODEL_ENTRY,
                    status: kokoroStatus,
                    downloadProgress: kokoroStatus === 'ready' ? 1 : 0,
                };
            }

            let storageUsedBytes = 0;
            try {
                const storageStatus = await getStorageStatus();
                storageUsedBytes = storageStatus.usedBytes;
            } catch (error) {
                logger.warn(`[BrowserAi] Storage usage probe failed: ${String(error)}`);
            }

            // ── 4. Populate model registry store ───────────────────────────
            modelRegistryStore.set({
                ddspInstruments,
                kokoroModel,
                diffSingerVoicebanks: [],
                vocoder: null,
                storageUsedBytes,
            });

            logger.info(
                `[BrowserAi] Registry initialized: ${String(ddspInstruments.length)} DDSP instruments, Kokoro: ${kokoroModel?.status ?? 'withheld'}`
            );

            // ── 5. Subscribe to MIDI note edits — mark rendered phrases stale on edit ──
            // The unsubscribe function is stored at module scope so it is not garbage-collected
            // and can be called if the module is ever torn down (e.g. in tests or HMR).
            midiStaleSubscription?.();

            // Do NOT snapshot the baseline at subscribe time: midiStore may not be
            // hydrated yet (Automerge loads asynchronously), so midiStore.value is the
            // empty seed `{}` until the first emission lands. If MIDI hydrates *after*
            // BrowserAi, diffing a populated map against that empty baseline would mark
            // every already-rendered phrase stale. Instead, adopt the first emission as
            // the baseline and only compare from the second emission onward.
            const { subscribe } = midiNoteEditSource.read('initBrowserAi');
            let prevNotesByClipId: Readonly<Record<string, unknown>> | undefined;
            midiStaleSubscription = subscribe((next) => {
                const nextNotesByClipId = next?.notesByClipId ?? {};

                // First emission (incl. the hydration emission): establish the baseline
                // without flagging anything stale.
                if (prevNotesByClipId === undefined) {
                    prevNotesByClipId = nextNotesByClipId;
                    return;
                }

                const queueState = renderQueueStore.value;
                if (!queueState) {
                    prevNotesByClipId = nextNotesByClipId;
                    return;
                }

                const renderedStatuses = new Set(['preview', 'final', 'stale']);
                for (const clipId of Object.keys(nextNotesByClipId)) {
                    // Compare by reference — note arrays are replaced on every edit
                    if (nextNotesByClipId[clipId] !== prevNotesByClipId[clipId]) {
                        const ddspPhraseId = getDdspPhraseId(clipId);
                        for (const phraseId of [clipId, ddspPhraseId]) {
                            // A completed canonical DDSP phrase carries its exact render-source
                            // fingerprint. ClipMidiAiSection owns invalidation for those phrases,
                            // so this coarse note-reference subscription remains only as a
                            // backward-compatible fallback for untracked DDSP previews.
                            if (
                                phraseId === ddspPhraseId &&
                                queueState.phraseSourceFingerprints?.[phraseId] !== undefined
                            ) {
                                continue;
                            }
                            const currentStatus = queueState.phraseStatusMap[phraseId];
                            if (!currentStatus || !renderedStatuses.has(currentStatus)) {
                                continue;
                            }
                            markPhraseStale(phraseId);
                            logger.debug(`[BrowserAi] Phrase ${phraseId} marked stale after MIDI edit`);
                        }
                    }
                }
                prevNotesByClipId = nextNotesByClipId;
            });
        }
);
