import { describe, it, expect, vi, beforeEach } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';

const subscribe_to_midi_store = vi.hoisted(() => vi.fn(() => () => undefined));

import { type CapabilityReport } from '../../models/CapabilityReport';
import { KOKORO_MODEL_ARTIFACT } from '../../models/KokoroArtifactManifest';
import { type StorageStatus } from '../../models/StorageStatus';
import { WebGpuProbeTimeoutError } from '../../models/WebGpuProbe';
import { capabilityStore } from '../../stores/capabilityStore';
import { modelRegistryStore } from '../../stores/modelRegistryStore';
import { initBrowserAi } from '../initBrowserAi';
import { midiNoteEditSource } from '../midiNoteEditSource';

// The MIDI note edits the composition root hands BrowserAi; this spec reads none.
midiNoteEditSource.configure({ subscribe: subscribe_to_midi_store });

type DetectCapabilitiesRepo = (input?: {
    forceRefresh?: boolean;
    measureInference?: boolean;
}) => Promise<CapabilityReport>;
type CheckVerifiedModel = () => Promise<boolean>;

function create_logger_mock(): { info: (m: string) => void; warn: (m: string) => void; debug: (m: string) => void } {
    return {
        info: vi.fn(),
        warn: vi.fn(),
        debug: vi.fn(),
    };
}

async function pass_through_ddsp_lock<TResult>(
    _id: string,
    _mode: 'exclusive' | 'shared',
    operation: () => Promise<TResult>
): Promise<TResult> {
    return operation();
}

const empty_storage_status: StorageStatus = {
    usedBytes: 0,
    limitBytes: 2 * 1024 * 1024 * 1024,
    persisted: false,
    availableBytes: null,
};

const supported_report: CapabilityReport = {
    capability: 'supported',
    webGpu: { status: 'supported' },
    webGpuTier: 'webgpu-fast',
    crossOriginIsolated: true,
    workerAvailable: true,
    opfsAvailable: true,
    inference: {
        status: 'measured',
        modelId: KOKORO_MODEL_ARTIFACT.id,
        executionProviders: ['webgpu', 'wasm'],
        audioSeconds: 4,
        elapsedSeconds: 2,
        realtimeFactor: 2,
    },
    detectedAt: 1_803_556_800_000,
};

// A later cold start on a regressed WebView2/WebGPU runtime: the same machine now
// probes as unsupported. Cold-start detection must surface this, not reuse a stale
// first-launch report.
const regressed_report: CapabilityReport = {
    capability: 'unsupported-browser',
    webGpu: { status: 'unavailable', reason: 'device-unavailable' },
    webGpuTier: 'not-measured',
    crossOriginIsolated: false,
    workerAvailable: true,
    opfsAvailable: true,
    inference: { status: 'not-measured', reason: 'no-webgpu' },
    detectedAt: 1_803_643_200_000,
};

describe('BrowserAi capabilityColdStart', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        capabilityStore.set({ phase: 'idle' });
        modelRegistryStore.set({
            ddspInstruments: [],
            kokoroModel: null,
            diffSingerVoicebanks: [],
            vocoder: null,
            storageUsedBytes: 0,
        });
    });

    it('forces a fresh capability probe on cold start rather than accepting a cached report', async () => {
        const detect_capabilities_repo = vi.fn<DetectCapabilitiesRepo>().mockResolvedValue(supported_report);
        const check_verified_model = vi.fn<CheckVerifiedModel>().mockResolvedValue(false);

        injectDependencies(initBrowserAi, {
            requestPersistentStorage: vi.fn().mockResolvedValue(false),
            logger: create_logger_mock(),
            detectCapabilitiesRepo: detect_capabilities_repo,
            checkVerifiedModel: check_verified_model,
            checkDdspInstrumentReady: vi.fn().mockResolvedValue(false),
            getStorageStatus: vi.fn().mockResolvedValue(empty_storage_status),
            withDdspInstrumentLock: pass_through_ddsp_lock,
        });

        await initBrowserAi();

        expect(detect_capabilities_repo).toHaveBeenCalledWith({ forceRefresh: true, measureInference: false });
        expect(capabilityStore.value).toEqual({ phase: 'done', report: supported_report });
    });

    it('re-detects on every cold start so a later WebGPU regression replaces the earlier report', async () => {
        const detect_capabilities_repo = vi
            .fn<DetectCapabilitiesRepo>()
            .mockResolvedValueOnce(supported_report)
            .mockResolvedValueOnce(regressed_report);
        const check_verified_model = vi.fn<CheckVerifiedModel>().mockResolvedValue(false);

        injectDependencies(initBrowserAi, {
            requestPersistentStorage: vi.fn().mockResolvedValue(false),
            logger: create_logger_mock(),
            detectCapabilitiesRepo: detect_capabilities_repo,
            checkVerifiedModel: check_verified_model,
            checkDdspInstrumentReady: vi.fn().mockResolvedValue(false),
            getStorageStatus: vi.fn().mockResolvedValue(empty_storage_status),
            withDdspInstrumentLock: pass_through_ddsp_lock,
        });

        // First cold start: healthy runtime.
        await initBrowserAi();
        expect(capabilityStore.value).toEqual({ phase: 'done', report: supported_report });

        // Second cold start on a regressed runtime: detection runs again (forceRefresh),
        // and the regressed report replaces the earlier one instead of being skipped.
        await initBrowserAi();

        expect(detect_capabilities_repo).toHaveBeenCalledTimes(2);
        expect(detect_capabilities_repo).toHaveBeenNthCalledWith(1, { forceRefresh: true, measureInference: false });
        expect(detect_capabilities_repo).toHaveBeenNthCalledWith(2, { forceRefresh: true, measureInference: false });
        expect(capabilityStore.value).toEqual({ phase: 'done', report: regressed_report });
    });

    it('settles capabilityStore to timed-out when the cold-start GPU probe times out', async () => {
        const detect_capabilities_repo = vi
            .fn<DetectCapabilitiesRepo>()
            .mockRejectedValue(new WebGpuProbeTimeoutError());
        const logger = create_logger_mock();

        injectDependencies(initBrowserAi, {
            requestPersistentStorage: vi.fn().mockResolvedValue(false),
            logger,
            detectCapabilitiesRepo: detect_capabilities_repo,
            checkVerifiedModel: vi.fn<CheckVerifiedModel>().mockResolvedValue(false),
            checkDdspInstrumentReady: vi.fn().mockResolvedValue(false),
            getStorageStatus: vi.fn().mockResolvedValue(empty_storage_status),
            withDdspInstrumentLock: pass_through_ddsp_lock,
        });

        await initBrowserAi();

        expect(capabilityStore.value).toEqual({ phase: 'timed-out' });
        expect(logger.warn).toHaveBeenCalledWith(
            '[BrowserAi] Capability detection timed out during startup — capability unknown'
        );
        expect(modelRegistryStore.value?.kokoroModel?.status).toBe('not-downloaded');
    });
});
