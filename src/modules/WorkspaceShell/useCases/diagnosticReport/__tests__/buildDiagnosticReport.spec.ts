import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { clearRecentErrorLogs } from '#/infra/logger/recentErrorLog';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { defaultEngineRtDiagnosticsState, engineRtDiagnosticsStore } from '#/modules/AudioEngine/stores';
import {
    defaultExternalPluginActivationState,
    defaultPluginScanState,
    externalPluginActivationStore,
    pluginScanStore,
} from '#/modules/PluginHost/stores';
import { preferencesStore } from '#/modules/Preferences/stores';
import { defaultPreferences } from '#/modules/Preferences/useCases';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { safeStartPromptStore } from '../../../stores/safeStartStore';
import { buildDiagnosticReport } from '../buildDiagnosticReport';

const mocks = vi.hoisted(() => ({
    collectDesktopDiagnosticSnapshot: vi.fn(),
    countAudioDevicesByKind: vi.fn(),
    refreshEngineRtDiagnostics: vi.fn(),
    getEngineDiagnostics: vi.fn(),
}));

vi.mock('../../../repositories/collectDesktopDiagnosticSnapshot', () => ({
    collectDesktopDiagnosticSnapshot: mocks.collectDesktopDiagnosticSnapshot,
}));

vi.mock('../../../repositories/countAudioDevicesByKind', () => ({
    countAudioDevicesByKind: mocks.countAudioDevicesByKind,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    refreshEngineRtDiagnostics: mocks.refreshEngineRtDiagnostics,
    getEngineDiagnostics: mocks.getEngineDiagnostics,
}));

describe('buildDiagnosticReport', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        clearRecentErrorLogs();
        preferencesStore.set({ ...defaultPreferences, audioLatencyProfile: 'highCapacity' });
        safeStartPromptStore.set(null);
        engineRtDiagnosticsStore.set({
            latest: {
                running: true,
                schedulerEventBufferOverflows: 0,
                arpeggiatorActiveNoteExhaustions: 0,
                effectIdCollisions: 0,
                unsupportedEffectAdditions: 0,
                unmappedSetParamCalls: 0,
                captureConsumerRefusals: 0,
                captureBlocksDropped: 0,
                captureInputUnderruns: 0,
                inputLatencyFrames: 32,
                sampleRate: 48_000,
                outputBufferFrames: 256,
                outputPathFrames: 512,
                outputStreamFault: null,
                events: [],
            },
            nativeEngineObserved: true,
            events: [{ type: 'streamError', side: 'input', kind: 'xrun' }],
        });
        pluginScanStore.set({
            ...defaultPluginScanState,
            scannedPlugins: [
                {
                    id: 'plug-hash-1',
                    name: 'FabFilter Pro-Q',
                    vendor: 'FabFilter',
                    format: 'VST3',
                    category: 'Effect',
                    path: '/Users/secretuser/Library/Audio/Plug-Ins/VST3/Pro-Q.vst3',
                    version: '3.24',
                    descriptor_id: 'cid-123',
                    num_inputs: 2,
                    num_outputs: 2,
                    num_parameters: 10,
                    has_custom_ui: true,
                },
            ],
            quarantined: [
                {
                    path: '/Users/secretuser/Library/Audio/Plug-Ins/CLAP/Crasher.clap',
                    reason: 'timed out',
                    quarantined_at_ms: 1_700_000_000_000,
                },
            ],
        });
        externalPluginActivationStore.set({
            byInstanceId: {
                'ext-inst-1': { status: 'error', message: 'failed in /Users/secretuser/tmp' },
            },
        });
        trackStore.set({
            ...defaultTrackState,
            tracks: [
                TrackDummy.create({
                    id: 't1',
                    name: 'Private Vocal Track Name',
                    devices: [
                        {
                            id: 'dev-1',
                            name: 'FabFilter Pro-Q',
                            type: 'vst3',
                            bypassed: false,
                            parameterValues: {},
                            externalPluginId: 'plug-hash-1',
                            externalInstanceId: 'ext-inst-1',
                        },
                    ],
                }),
            ],
        });

        mocks.collectDesktopDiagnosticSnapshot.mockResolvedValue({
            collectedAt: '2027-01-02T01:00:00.000Z',
            appVersion: '0.1.0',
            versions: { electron: '34.0.0', chrome: '132.0.0', node: '22.0.0', v8: '13.0.0' },
            system: {
                platform: 'darwin',
                release: '24.0.0',
                arch: 'arm64',
                cpuModel: 'Apple M2',
                cpuCores: 8,
                totalMemoryBytes: 17_179_869_184,
                gpuMemoryBudget: { state: 'unknown' },
            },
            crashContext: {
                crashedPreviously: true,
                startedAt: '2027-01-02T00:50:00.000Z',
                projectOpen: true,
                loadingPlugins: [
                    { instanceId: 'crash-inst', pluginId: 'clap:bad.plug', pluginName: 'BadPlug' },
                ],
            },
            crashDumps: {
                enabled: true,
                excludedByDefaultReason: 'Excluded by default',
                dumps: [],
            },
            recentMainErrors: [],
        });
        mocks.countAudioDevicesByKind.mockResolvedValue({ inputs: 2, outputs: 3 });
        mocks.refreshEngineRtDiagnostics.mockResolvedValue(null);
        mocks.getEngineDiagnostics.mockReturnValue({
            context: {
                state: 'running',
                sampleRate: 48_000,
                baseLatency: 0.01,
                outputLatency: 0.02,
                latencyProfile: 'highCapacity',
                latencyHint: 'playback',
            },
            playback: null,
            graph: {
                trackStrips: 1,
                busStrips: 0,
                sends: 0,
                sidechains: 0,
                deviceInstances: 1,
                pendingDeviceInstances: 0,
                failedDeviceInstances: 0,
                deviceInstancesByType: {},
                deviceAudioNodes: 1,
                graphSlotResourcesByLoadState: {
                    ready: { audioNodes: 1, audioWorkletProcessors: 0, workers: 0 },
                    pending: { audioNodes: 0, audioWorkletProcessors: 0, workers: 0 },
                    failed: { audioNodes: 0, audioWorkletProcessors: 0, workers: 0 },
                },
                deviceAudioWorkletProcessors: 0,
                deviceAudioWorkletProcessorsByType: {},
                stripMeterWorklets: 0,
                masterMeterWorklets: 0,
                graphAudioWorkletProcessors: 0,
                workerInstances: 0,
                workerInstancesByType: {},
                adjustmentLayerBuses: 0,
                adjustmentLayerBusesByEffectType: {},
                adjustmentLayerAudioNodes: 0,
                adjustmentLayerAudioWorkletProcessors: 0,
            },
            runtime: {
                trackedAudioScheduledSources: 0,
                processorLifecycle: { unmanaged: 0, continue: 0, continueIfNotQuiet: 0, tail: 0, sleep: 0 },
            },
        });
    });

    afterEach(() => {
        trackStore.set(defaultTrackState);
        pluginScanStore.set(defaultPluginScanState);
        externalPluginActivationStore.set(defaultExternalPluginActivationState);
        engineRtDiagnosticsStore.set(defaultEngineRtDiagnosticsState);
        preferencesStore.set(defaultPreferences);
        clearRecentErrorLogs();
        vi.restoreAllMocks();
    });

    it('collects shell, audio, plugin, and log data while omitting track names and user home paths', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        logger.error(new Error('Renderer crash detail at /Users/secretuser/file.sdaw'));

        const report = await buildDiagnosticReport();

        expect(mocks.refreshEngineRtDiagnostics).toHaveBeenCalledTimes(1);
        expect(report).toContain('BadPlug (clap:bad.plug)');
        expect(report).toContain('Audio latency profile: highCapacity');
        expect(report).toContain('Audio devices (counts by kind only): 2 inputs, 3 outputs');
        expect(report).toContain('Output buffer frames: 256');
        expect(report).toContain('streamError (input): xrun');
        expect(report).toContain('FabFilter Pro-Q | vendor=FabFilter | format=VST3 | version=3.24 | id=plug-hash-1 | status=error (failed in ~/tmp)');
        expect(report).toContain('~/Library/Audio/Plug-Ins/CLAP/Crasher.clap');
        expect(report).toContain('Error: Renderer crash detail at ~/file.sdaw');
        expect(report).not.toContain('Private Vocal Track Name');
        expect(report).not.toContain('/Users/secretuser');
        expect(report).not.toContain('Pro-Q.vst3');
    });
});
