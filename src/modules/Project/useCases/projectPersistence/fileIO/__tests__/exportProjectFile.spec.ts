import { beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { captureCachedAudioBuffersForExport } from '#/modules/AudioEngine/useCases';
import { captureProjectOriginalMedia } from '#/modules/Collaboration/useCases';
import { midiLearnStore } from '#/modules/ControlSurface/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { captureWrittenPortableBundle } from '../../../../__tests__/portableBundleTestHelper';
import { CANONICAL_PROJECT_ID_VERSION } from '../../../../models/ProjectData';
import { projectOriginalMediaPort } from '../../../../ports/projectOriginalMediaPort';
import { downloadProjectFile } from '../../../../repositories/project/downloadProjectFile';
import { projectLoadFailureStore } from '../../../../stores/projectLoadFailureStore';
import { pluginStateEditCount } from '../../saveProject/pluginStateEditCount';
import { cvGateProjection } from '../cvGateProjection';
import { exportProjectFile } from '../exportProjectFile';
import { midiLearnProjection } from '../midiLearnProjection';

import type { Track } from '#/modules/Arrangement/stores';
import type { DownloadProjectFileOutcome } from '../../../../repositories/project/downloadProjectFile';

const captureExternalPluginStatesMock = vi.hoisted(() =>
    vi.fn<() => Promise<{ readonly rejectedPlugins: readonly string[] }>>(() =>
        Promise.resolve({ rejectedPlugins: [] })
    )
);
const agentProjectRepairStateStoreMock = vi.hoisted((): { value: unknown } => ({ value: null }));
const projectLoading = vi.hoisted(() => ({ value: false }));
const trackStoreMock = vi.hoisted((): { value: { tracks: Track[] } } => ({ value: { tracks: [] } }));

vi.mock('../../../../repositories/project/downloadProjectFile', () => ({
    downloadProjectFile: vi.fn(() => Promise.resolve('written' as const)),
}));
vi.mock('../../../arrangement/syncCurrentArrangementToStore', () => ({ syncCurrentArrangementToStore: vi.fn() }));
vi.mock('#/infra/logger/appLogger', () => ({
    logger: {
        debug: vi.fn(),
        error: vi.fn(),
        info: vi.fn(),
        setWriters: vi.fn(),
        warn: vi.fn(),
    },
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('#/modules/CrdtDocument/stores', () => ({
    agentProjectRepairStateStore: agentProjectRepairStateStoreMock,
}));
vi.mock('#/modules/Collaboration/useCases', () => ({
    captureProjectOriginalMedia: vi.fn<() => Promise<{ media: Map<string, Blob>; unavailable: string[] }>>(() => {
        throw new Error('Unexpected original media capture in this fixture');
    }),
}));
vi.mock('#/modules/CrdtDocument/useCases', () => ({
    captureProjectRevision: vi.fn(() => 'export-revision'),
    exportRootCrdtDocument: vi.fn(() => new Uint8Array([0x85, 0x6f, 0x4a, 0x83, 1, 2])),
}));
vi.mock('#/modules/Routing/useCases', () => ({ getAllSidechainRoutes: () => [] }));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    captureCachedAudioBuffersForExport: vi.fn().mockResolvedValue({}),
    exportCachedAudioBuffers: vi.fn().mockResolvedValue({}),
    isMidiTransformDevice: (deviceType: string) => deviceType === 'yeast',
}));

const mixerSnapshotStoreMock = vi.hoisted(() => ({
    value: {
        snapshots: [
            {
                id: 'mix-bridge',
                name: 'Bridge',
                createdAt: 4,
                channels: [{ trackId: 'master', gain: 0.7, pan: 10, muted: false, soloed: true }],
            },
        ],
    },
}));
vi.mock('#/modules/Arrangement/stores', () => ({
    // `subscribe` is required: loading the real Yeast stores module (via
    // buildProjectData) subscribes to the track store at import time.
    trackStore: {
        get value() {
            return trackStoreMock.value;
        },
        subscribe: () => () => undefined,
    },
    markerStore: { value: { markers: [] } },
    mixerSnapshotStore: mixerSnapshotStoreMock,
    takeLaneStore: { value: undefined },
    adjustmentLayerStore: { value: { layers: [] } },
    vcaGroupStore: { value: { groups: [] } },
    gainEnvelopeStore: { value: { envelopes: {} } },
    warpStateStore: { value: { states: {} } },
}));
vi.mock('#/modules/Automation/stores', () => ({
    automationStore: { value: { lanes: [] } },
    modulationStore: { value: { modulators: [] } },
}));
vi.mock('#/modules/MIDI/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/stores')>()),
    midiStore: { value: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} } },
}));
vi.mock('#/modules/Transport/stores', () => ({
    transportStore: { value: { tempo: 120 } },
    tempoMapStore: { value: undefined },
    timeSignatureMapStore: { value: undefined },
}));
vi.mock('../../../../stores/arrangementStore', () => ({
    arrangementStore: { value: { arrangements: [], activeArrangementId: 'a' } },
}));
vi.mock('../../../../stores/projectStore', () => ({
    projectStore: {
        get value() {
            return {
                // buildProjectData refuses to serialize without a canonical
                // project id; this fixture predates that guard.
                projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
                name: 'P',
                createdAt: 1,
                keyRoot: 0,
                scaleName: 'major',
                tuning: { name: '12-TET', frequencies: [] },
                loading: projectLoading.value,
            };
        },
    },
}));
vi.mock('../../saveProject/captureExternalPluginStates', () => ({
    captureExternalPluginStates: captureExternalPluginStatesMock,
}));

const MISSING_ORIGINAL_HASH = 'sha256:0000000000000000000000000000000000000000000000000000000000000001';

function seedMissingOriginalExport(): void {
    const track: Track = {
        id: 'track',
        name: 'Audio',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#fff',
        clips: [],
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt',
        alternatives: [{ id: 'alt', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
    };
    track.clips.push({
        id: 'clip',
        trackId: track.id,
        name: 'Take',
        startBeat: 0,
        endBeat: 4,
        type: 'audio',
        audioBufferId: 'pcm',
        assetHash: MISSING_ORIGINAL_HASH,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#fff',
        locked: false,
        muted: false,
    });
    trackStoreMock.value = { tracks: [track] };
    vi.mocked(captureCachedAudioBuffersForExport).mockResolvedValue({
        pcm: {
            sampleRate: 48_000,
            numberOfChannels: 1,
            length: 4,
            readChannelSlice: () => new Float32Array([0.1, 0.2, 0.3, 0.4]),
        },
    });
    vi.mocked(captureProjectOriginalMedia).mockResolvedValueOnce({
        media: new Map(),
        unavailable: [MISSING_ORIGINAL_HASH],
    });
}

// The composition root's MIDI learn projection over the live store, and a
// CV/gate projection holding no outputs: the registrar itself cannot load
// while whole module barrels are mocked.
midiLearnProjection.configure({ readMidiLearn: () => midiLearnStore.value });
cvGateProjection.configure({ readCvGate: () => null });

describe('exportProjectFile', () => {
    beforeEach(() => {
        projectOriginalMediaPort.configure({
            capture: captureProjectOriginalMedia,
            restore: async () => undefined,
            activate: async () => undefined,
        });
        agentProjectRepairStateStoreMock.value = null;
        projectLoading.value = false;
        projectLoadFailureStore.set(null);
        vi.mocked(downloadProjectFile).mockClear();
        vi.mocked(logger.error).mockClear();
        vi.mocked(notifyUser).mockClear();
        vi.mocked(captureCachedAudioBuffersForExport).mockClear();
        vi.mocked(captureCachedAudioBuffersForExport).mockResolvedValue({});
        captureExternalPluginStatesMock.mockClear();
        trackStoreMock.value = { tracks: [] };
    });

    it.each(['loading', 'failed'] as const)('does not capture or export when the project is %s', async (state) => {
        if (state === 'loading') {
            projectLoading.value = true;
        } else {
            projectLoadFailureStore.set({ message: 'failed', projectName: 'project' });
        }
        await exportProjectFile();
        expect(captureExternalPluginStatesMock).not.toHaveBeenCalled();
        expect(captureCachedAudioBuffersForExport).not.toHaveBeenCalled();
        expect(downloadProjectFile).not.toHaveBeenCalled();
    });

    it('does not read project audio if loading starts during plugin capture', async () => {
        const capture = Promise.withResolvers<{ readonly rejectedPlugins: readonly string[] }>();
        captureExternalPluginStatesMock.mockReturnValueOnce(capture.promise);
        const exporting = exportProjectFile();
        projectLoading.value = true;
        capture.resolve({ rejectedPlugins: [] });
        await exporting;
        expect(captureCachedAudioBuffersForExport).not.toHaveBeenCalled();
        expect(downloadProjectFile).not.toHaveBeenCalled();
    });

    it('writes the canonical-ID version with mixer snapshots and discloses the live-only setup', async () => {
        pluginStateEditCount.record();

        await exportProjectFile();

        expect(downloadProjectFile).toHaveBeenCalledTimes(1);
        const captured = await captureWrittenPortableBundle(
            vi.mocked(downloadProjectFile).mock.calls[0]![0].writeBundle
        );
        expect(captured.entryOrder.at(-1)).toBe('manifest.json');
        expect(captured.snapshot.version).toBe(CANONICAL_PROJECT_ID_VERSION);
        expect(captured.snapshot.mixerSnapshots).toEqual(mixerSnapshotStoreMock.value);
        expect(captured.snapshot.audioBuffers).toBeUndefined();
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Project exported successfully. Setlist and Loop Station setups are not included in the exported project file — they stay in this live session only.',
            'info'
        );
    });

    // #6558: the file holds a stale chunk for a plugin whose state could not be read.
    it.each([
        {
            failure: 'a plugin whose state could not be read',
            capture: () => Promise.resolve({ rejectedPlugins: ['serum'] }),
        },
        { failure: 'a capture that threw', capture: () => Promise.reject(new Error('plugin host gone')) },
    ])('writes the file but does not report success after $failure', async ({ capture }) => {
        captureExternalPluginStatesMock.mockImplementationOnce(capture);

        await exportProjectFile();

        expect(downloadProjectFile).toHaveBeenCalledTimes(1);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('could not be read'), 'warning');
        expect(notifyUser).not.toHaveBeenCalledWith(expect.stringContaining('Project exported successfully'), 'info');
    });

    it('warns after a written download when a plugin reported an edit during the download', async () => {
        const downloadStarted = Promise.withResolvers<void>();
        const download = Promise.withResolvers<DownloadProjectFileOutcome>();
        vi.mocked(downloadProjectFile).mockImplementationOnce(() => {
            downloadStarted.resolve();
            return download.promise;
        });

        const exporting = exportProjectFile();
        await downloadStarted.promise;
        pluginStateEditCount.record();
        expect(notifyUser).not.toHaveBeenCalled();
        download.resolve('written');
        await exporting;

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Project exported, but one or more plugins reported changes during export — the file may contain an earlier plugin state.',
            'warning'
        );
    });

    it('warns when a plugin reports an edit before capture has finished', async () => {
        captureExternalPluginStatesMock.mockImplementationOnce(async () => {
            pluginStateEditCount.record();
            return { rejectedPlugins: [] };
        });

        await exportProjectFile();

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Project exported, but one or more plugins reported changes during export — the file may contain an earlier plugin state.',
            'warning'
        );
    });

    it('reports unavailable originals only after writing playable PCM and its archive marker', async () => {
        seedMissingOriginalExport();

        await exportProjectFile();

        const captured = await captureWrittenPortableBundle(
            vi.mocked(downloadProjectFile).mock.calls[0]![0].writeBundle
        );
        expect(captured.manifest.assets).toHaveLength(1);
        expect(captured.manifest.assets[0]?.bufferIds).toEqual(['pcm']);
        expect(captured.manifest.unavailableOriginals).toEqual([MISSING_ORIGINAL_HASH]);
        expect(notifyUser).toHaveBeenCalledWith(
            'Project exported with 1 unavailable original audio file — playable audio is included, but the original source files cannot be recovered from this export.',
            'warning'
        );
        expect(notifyUser).not.toHaveBeenCalledWith(expect.stringContaining('Project exported successfully'), 'info');
        expect(notifyUser).not.toHaveBeenCalledWith(expect.stringContaining('could not be bundled'), 'warning');
    });

    it('does not report unavailable originals when that export is cancelled', async () => {
        seedMissingOriginalExport();
        vi.mocked(downloadProjectFile).mockResolvedValueOnce('cancelled');

        await exportProjectFile();

        expect(downloadProjectFile).toHaveBeenCalledTimes(1);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('reports a late plugin edit alongside missing PCM and originals', async () => {
        seedMissingOriginalExport();
        vi.mocked(captureCachedAudioBuffersForExport).mockResolvedValueOnce({});
        vi.mocked(downloadProjectFile).mockImplementationOnce(async () => {
            pluginStateEditCount.record();
            return 'written';
        });

        await exportProjectFile();

        expect(downloadProjectFile).toHaveBeenCalledTimes(1);
        expect(notifyUser).toHaveBeenCalledWith(
            '1 audio file could not be bundled with the export — the project may not play back correctly on another machine.',
            'warning'
        );
        expect(notifyUser).toHaveBeenCalledWith(
            'Project exported with 1 unavailable original audio file — the original source files cannot be recovered from this export.',
            'warning'
        );
        expect(notifyUser).toHaveBeenCalledWith(
            'Project exported, but one or more plugins reported changes during export — the file may contain an earlier plugin state.',
            'warning'
        );
        expect(notifyUser).toHaveBeenCalledTimes(3);
    });

    it('captures live native plugin state before building the export (no prior save required)', async () => {
        await exportProjectFile();

        expect(captureExternalPluginStatesMock).toHaveBeenCalledTimes(1);
        // Capture must run before the snapshot is downloaded, so an export with no
        // prior save still ships the current host chunk rather than a stale one.
        const captureOrder = captureExternalPluginStatesMock.mock.invocationCallOrder[0]!;
        const downloadOrder = vi.mocked(downloadProjectFile).mock.invocationCallOrder[0]!;
        expect(captureOrder).toBeLessThan(downloadOrder);
    });

    it('does not download a project snapshot while raw CRDT project repair is required', async () => {
        agentProjectRepairStateStoreMock.value = {
            audioGraphValid: true,
            detectedRevision: 'revision-with-invalid-adjustment-layers',
            inspectionAvailable: true,
            projectInvariantsValid: false,
            rawProjectRetained: true,
            repairCandidates: [
                {
                    kind: 'repair-project-invariants',
                    targetIds: ['@project/raw/adjustmentLayers'],
                },
            ],
            status: 'repair-required',
        };

        await exportProjectFile();

        expect(downloadProjectFile).not.toHaveBeenCalled();
        expect(captureCachedAudioBuffersForExport).not.toHaveBeenCalled();
    });

    it('does not download when CRDT repair becomes required during audio export', async () => {
        seedMissingOriginalExport();
        vi.mocked(captureProjectOriginalMedia).mockReset();
        let resolveAudioExport!: (buffers: Record<string, never>) => void;
        vi.mocked(captureCachedAudioBuffersForExport).mockReturnValue(
            new Promise<Record<string, never>>((resolve) => {
                resolveAudioExport = resolve;
            })
        );

        const exportPromise = exportProjectFile();
        await vi.waitFor(() => {
            expect(captureCachedAudioBuffersForExport).toHaveBeenCalledTimes(1);
        });
        agentProjectRepairStateStoreMock.value = {
            audioGraphValid: true,
            detectedRevision: 'repair-entered-during-audio-export',
            inspectionAvailable: true,
            projectInvariantsValid: false,
            rawProjectRetained: true,
            repairCandidates: [
                {
                    kind: 'repair-project-invariants',
                    targetIds: ['@project/raw/adjustmentLayers'],
                },
            ],
            status: 'repair-required',
        };
        resolveAudioExport({});

        await exportPromise;

        expect(downloadProjectFile).not.toHaveBeenCalled();
    });

    it('passes a live repair-state authority predicate to the download boundary', async () => {
        let suppliedShouldWrite: (() => boolean) | undefined;
        vi.mocked(downloadProjectFile).mockImplementationOnce(({ shouldWrite }) => {
            suppliedShouldWrite = shouldWrite;
            agentProjectRepairStateStoreMock.value = {
                audioGraphValid: true,
                detectedRevision: 'repair-entered-before-download-write',
                inspectionAvailable: true,
                projectInvariantsValid: false,
                rawProjectRetained: true,
                repairCandidates: [
                    {
                        kind: 'repair-project-invariants',
                        targetIds: ['@project/raw/adjustmentLayers'],
                    },
                ],
                status: 'repair-required',
            };
            return Promise.resolve(shouldWrite() ? 'written' : 'rejected-stale');
        });

        await exportProjectFile();

        expect(suppliedShouldWrite).toEqual(expect.any(Function));
        expect(suppliedShouldWrite?.()).toBe(false);
        expect(notifyUser).not.toHaveBeenCalledWith(expect.stringContaining('Project exported successfully'), 'info');
    });

    it.each(['cancelled', 'rejected-stale'] as const)(
        'does not announce export completion after a plugin edit when download is %s',
        async (outcome) => {
            vi.mocked(downloadProjectFile).mockImplementationOnce(async () => {
                pluginStateEditCount.record();
                return outcome;
            });

            await exportProjectFile();

            expect(notifyUser).not.toHaveBeenCalled();
        }
    );

    it('reports a failed project-file download without rejecting the export action', async () => {
        const failure = new Error('save dialog failed');
        vi.mocked(downloadProjectFile).mockImplementationOnce(async () => {
            pluginStateEditCount.record();
            throw failure;
        });

        await expect(exportProjectFile()).resolves.toBeUndefined();

        expect(logger.error).toHaveBeenCalledTimes(1);
        const loggedError = vi.mocked(logger.error).mock.calls[0]?.[0];
        expect(loggedError).toBeInstanceOf(Error);
        expect(loggedError).toMatchObject({ message: 'Project export failed', cause: failure });
        expect(notifyUser).toHaveBeenCalledTimes(1);
        expect(notifyUser).toHaveBeenCalledWith('Failed to export project', 'error');
        expect(notifyUser).not.toHaveBeenCalledWith(expect.stringContaining('Project exported successfully'), 'info');
    });
});
