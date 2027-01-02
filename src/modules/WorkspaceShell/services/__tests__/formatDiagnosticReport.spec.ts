import { describe, expect, it } from 'vitest';

import { formatDiagnosticReport, type DiagnosticReportInput } from '../formatDiagnosticReport';

const createBaseInput = (): DiagnosticReportInput => ({
    collectedAt: '2027-01-02T00:00:00.000Z',
    shellSnapshot: {
        collectedAt: '2027-01-02T00:00:00.000Z',
        appVersion: '0.1.0',
        versions: { electron: '34.1.0', chrome: '132.0.0', node: '22.11.0', v8: '13.0.0' },
        system: {
            platform: 'darwin',
            release: '24.2.0',
            arch: 'arm64',
            cpuModel: 'Apple M3 Max',
            cpuCores: 14,
            totalMemoryBytes: 34_359_738_368,
            gpuMemoryBudget: { state: 'known', bytes: 25_769_803_776 },
        },
        crashContext: {
            crashedPreviously: true,
            startedAt: '2027-01-01T23:50:00.000Z',
            projectOpen: true,
            loadingPlugins: [{ instanceId: 'inst-1', pluginId: 'clap:com.crash.synth', pluginName: 'CrashSynth' }],
        },
        crashDumps: {
            enabled: true,
            excludedByDefaultReason:
                'Crash dump files (.dmp) contain raw process memory and may include sensitive data, so they are excluded by default.',
            dumps: [{ fileName: 'renderer-crash.dmp', sizeBytes: 12_288, modifiedAt: '2027-01-01T23:50:05.000Z' }],
        },
        recentMainErrors: [
            { timestamp: '2027-01-01T23:50:01.000Z', level: 'error', message: '[shell] render process gone: crashed' },
        ],
    },
    webRuntime: { userAgent: 'Mozilla/5.0', platform: 'MacIntel', hardwareConcurrency: 14 },
    fallbackCrashContext: { crashedPreviously: false, loadingPlugins: [] },
    audioLatencyProfile: 'lowLatency',
    webAudioDiagnostics: {
        context: {
            state: 'running',
            sampleRate: 48_000,
            baseLatency: 0.005,
            outputLatency: 0.01,
            latencyProfile: 'lowLatency',
            latencyHint: 'interactive',
        },
        playback: null,
        graph: {
            trackStrips: 2,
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
    },
    audioDeviceCounts: { inputs: 1, outputs: 2 },
    nativeRtDiagnostics: {
        running: true,
        schedulerEventBufferOverflows: 0,
        arpeggiatorActiveNoteExhaustions: 0,
        effectIdCollisions: 0,
        unsupportedEffectAdditions: 0,
        unmappedSetParamCalls: 0,
        captureConsumerRefusals: 0,
        captureBlocksDropped: 0,
        captureInputUnderruns: 1,
        inputLatencyFrames: 64,
        sampleRate: 48_000,
        outputBufferFrames: 128,
        outputPathFrames: 256,
        outputStreamFault: 'deviceChanged',
        events: [],
    },
    nativeRtEvents: [{ type: 'streamError', side: 'output', kind: 'deviceChanged' }],
    pluginsInUse: [
        {
            name: 'Surge XT',
            vendor: 'Surge Synth Team',
            format: 'CLAP',
            version: '1.3.1',
            pluginId: 'clap:org.surge-synth-team.surge-xt',
            status: 'active',
        },
    ],
    quarantinedPlugins: [
        {
            path: '/Users/alice/Library/Audio/Plug-Ins/CLAP/Bad.clap',
            reason: 'helper crashed with SIGSEGV',
            quarantined_at_ms: 1_700_000_000_000,
        },
    ],
    recentRendererErrors: [
        {
            timestamp: '2027-01-02T00:00:00.000Z',
            level: 'warn',
            message: 'Failed loading /Users/alice/SecretProject/clip.wav',
        },
    ],
});

describe('formatDiagnosticReport', () => {
    it('formats versions, crash context, crashing plugins, audio diagnostics, plug-ins in use, and logs', () => {
        const report = formatDiagnosticReport(createBaseInput());

        expect(report).toContain('Nothing is sent automatically.');
        expect(report).toContain('App version: 0.1.0');
        expect(report).toContain('Electron 34.1.0');
        expect(report).toContain('Apple M3 Max (14 cores)');
        expect(report).toContain('Started after crash: yes');
        expect(report).toContain('Previous session started: 2027-01-01T23:50:00.000Z');
        expect(report).toContain('CrashSynth (clap:com.crash.synth)');
        expect(report).toContain('renderer-crash.dmp (12.0 KiB (12288 bytes), 2027-01-01T23:50:05.000Z)');
        expect(report).toContain('excluded by default');
        expect(report).toContain('Audio latency profile: lowLatency');
        expect(report).toContain('Audio devices (counts by kind only): 1 inputs, 2 outputs');
        expect(report).toContain('Native engine running: yes');
        expect(report).toContain('Output buffer frames: 128');
        expect(report).toContain('Output stream fault: deviceChanged');
        expect(report).toContain('captureInputUnderruns=1');
        expect(report).toContain('streamError (output): deviceChanged');
        expect(report).toContain('Surge XT | vendor=Surge Synth Team | format=CLAP | version=1.3.1');
        expect(report).toContain('~/Library/Audio/Plug-Ins/CLAP/Bad.clap');
        expect(report).toContain('~/SecretProject/clip.wav');
        expect(report).toContain('[shell] render process gone: crashed');
    });

    it('redacts home paths, spaced usernames, JSON-escaped paths, API keys, Basic auth, and query keys across all sections', () => {
        const openAiKey = ['sk', 'proj', 'DiagnosticSecret123456'].join('-');
        const googleKey = ['AIza', 'SyDiagnosticSecret1234567890'].join('');
        const basicSecret = ['dXNlcjpw', 'YXNzMTIz'].join('');
        const querySecret = ['query', 'key', 'secret', '77'].join('_');
        const authUrl = ['https://', 'anna', ':', 'mysecretpass', '@relay.example.com/upload'].join('');
        const input = createBaseInput();

        const report = formatDiagnosticReport({
            ...input,
            quarantinedPlugins: [
                {
                    path: '/Users/Jane Doe/Library/Audio/Plug-Ins/CLAP/Bad.clap',
                    reason: 'C:\\\\Users\\\\alice\\\\song.sdaw failed',
                    quarantined_at_ms: 1_700_000_000_000,
                },
            ],
            recentRendererErrors: [
                {
                    timestamp: '2027-01-02T00:00:00.000Z',
                    level: 'error',
                    message: [
                        `key=${openAiKey}`,
                        `g=${googleKey}`,
                        `url=${authUrl}`,
                        `q=https://api.example.com/search?key=${querySecret}&v=1`,
                        `{"Authorization":"Basic ${basicSecret}"}`,
                        'path=/users/anna/song',
                    ].join(' '),
                },
            ],
        });

        expect(report).not.toContain(openAiKey);
        expect(report).not.toContain(googleKey);
        expect(report).not.toContain(basicSecret);
        expect(report).not.toContain(querySecret);
        expect(report).not.toContain('mysecretpass');
        expect(report).not.toContain('/users/anna');
        expect(report).not.toContain('/Users/Jane Doe');
        expect(report).not.toContain('C:\\\\Users\\\\alice');
        expect(report).not.toContain('/Users/alice');
        expect(report).toContain('~/Library/Audio/Plug-Ins/CLAP/Bad.clap');
        expect(report).toContain('~\\\\song.sdaw');
        expect(report).toContain('https://[REDACTED]:[REDACTED]@relay.example.com/upload');
        expect(report).toContain('?key=[REDACTED]&v=1');
        expect(report).toContain('"Authorization":"[REDACTED]"');
        expect(report).toContain('~/song');
    });

    it('renders web runtime fallback when shellSnapshot is null', () => {
        const input = createBaseInput();
        const report = formatDiagnosticReport({
            ...input,
            shellSnapshot: null,
            fallbackCrashContext: { crashedPreviously: false, loadingPlugins: [] },
        });

        expect(report).toContain('Runtime: Web (Mozilla/5.0)');
        expect(report).toContain('Platform: MacIntel');
        expect(report).toContain('Started after crash: no');
        expect(report).toContain('excluded by default');
    });
});
