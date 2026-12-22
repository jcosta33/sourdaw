import { beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { exportCachedAudioBuffers } from '#/modules/AudioEngine/useCases';
import { captureProjectOriginalMedia } from '#/modules/Collaboration/useCases';
import { midiLearnStore } from '#/modules/ControlSurface/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { CANONICAL_PROJECT_ID_VERSION, type ProjectData } from '../../../../models/ProjectData';
import { projectOriginalMediaPort } from '../../../../ports/projectOriginalMediaPort';
import { downloadProjectFile } from '../../../../repositories/project/downloadProjectFile';
import { pluginStateEditCount } from '../../saveProject/pluginStateEditCount';
import { cvGateProjection } from '../cvGateProjection';
import { exportProjectFile } from '../exportProjectFile';
import { midiLearnProjection } from '../midiLearnProjection';

import type { Track } from '#/modules/Arrangement/stores';
import type { DownloadProjectFileOutcome } from '../../../../repositories/project/downloadProjectFile';
import type { ProjectDataWithOriginalMedia } from '../projectOriginalMediaArchive';

const captureExternalPluginStatesMock = vi.hoisted(() =>
    vi.fn<() => Promise<{ readonly rejectedPlugins: readonly string[] }>>(() =>
        Promise.resolve({ rejectedPlugins: [] })
    )
);
const agentProjectRepairStateStoreMock = vi.hoisted((): { value: unknown } => ({ value: null }));
const trackStoreMock = vi.hoisted((): { value: { tracks: Track[] } } => ({ value: { tracks: [] } }));

vi.mock('../../../../repositories/project/downloadProjectFile', () => ({
    downloadProjectFile: vi.fn(() => Promise.resolve({ status: 'written' as const, fileName: 'P.sourdaw' })),
}));
const changedSinceSnapshotMock = vi.hoisted(() => ({ value: false }));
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
    captureProjectIdentity: vi.fn(() => 'export-identity'),
    captureProjectRevision: vi.fn(() => 'export-revision'),
    settledProjectRevisionMatchesLiveIgnoringSaveWrites: vi.fn(() => !changedSinceSnapshotMock.value),
}));
vi.mock('#/modules/Routing/useCases', () => ({ getAllSidechainRoutes: () => [] }));
vi.mock('#/modules/AudioEngine/useCases', () => {
    const exportCachedAudioBuffers = vi.fn().mockResolvedValue({});
    return {
        exportCachedAudioBuffers,
        isMidiTransformDevice: (deviceType: string) => deviceType === 'yeast',
        isAudioExportTooLargeError: () => false,
        openCachedAudioBufferExport: ({ bufferIds }: { bufferIds: string[] }) => ({
            exportBuffers: () => exportCachedAudioBuffers({ bufferIds }),
            release: () => undefined,
        }),
    };
});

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
        value: {
            // buildProjectData refuses to serialize without a canonical
            // project id; this fixture predates that guard.
            projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
            name: 'P',
            createdAt: 1,
            keyRoot: 0,
            scaleName: 'major',
            tuning: { name: '12-TET', frequencies: [] },
        },
    },
}));
vi.mock('../../saveProject/captureExternalPluginStates', () => ({
    captureExternalPluginStates: captureExternalPluginStatesMock,
}));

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
        assetHash: 'sha256:missing-original',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#fff',
        locked: false,
        muted: false,
    });
    trackStoreMock.value = { tracks: [track] };
    vi.mocked(exportCachedAudioBuffers).mockResolvedValue({
        pcm: { sampleRate: 48_000, numberOfChannels: 1, channelData: ['playable-pcm'] },
    });
    vi.mocked(captureProjectOriginalMedia).mockResolvedValueOnce({
        media: new Map(),
        unavailable: ['sha256:missing-original'],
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
        vi.mocked(downloadProjectFile).mockClear();
        vi.mocked(logger.error).mockClear();
        vi.mocked(notifyUser).mockClear();
        vi.mocked(exportCachedAudioBuffers).mockClear();
        vi.mocked(exportCachedAudioBuffers).mockResolvedValue({});
        captureExternalPluginStatesMock.mockClear();
        trackStoreMock.value = { tracks: [] };
        changedSinceSnapshotMock.value = false;
    });

    it('writes the compatible canonical-ID version and discloses the live-only setup', async () => {
        pluginStateEditCount.record();

        await expect(exportProjectFile()).resolves.toBe('written');

        expect(downloadProjectFile).toHaveBeenCalledTimes(1);
        const written = vi.mocked(downloadProjectFile).mock.calls[0]?.[0].data as ProjectData;
        expect(written.version).toBe(CANONICAL_PROJECT_ID_VERSION);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Project exported to "P.sourdaw". Setlist and Loop Station setups are not included in the exported project file — they stay in this live session only.',
            'info'
        );
    });

    it('adds the changes sentence to the first warning of a file edited after its snapshot', async () => {
        seedMissingOriginalExport();
        vi.mocked(exportCachedAudioBuffers).mockResolvedValueOnce({});
        changedSinceSnapshotMock.value = true;

        await exportProjectFile();

        expect(vi.mocked(notifyUser).mock.calls).toEqual([
            [
                'Project exported to "P.sourdaw", but 1 audio file could not be bundled — the project may not play back correctly on another machine. Changes made during the export are not in it — the file holds the project from when the export began.',
                'warning',
            ],
            [
                'Project exported to "P.sourdaw" with 1 unavailable original audio file — the original source files cannot be recovered from this export.',
                'warning',
            ],
        ]);
    });

    it.each([
        ['cancelled', 'cancelled'],
        ['rejected-stale', 'refused'],
    ] as const)(
        'does not claim missing audio in a file it did not write when the download is %s',
        async (status, ending) => {
            seedMissingOriginalExport();
            vi.mocked(exportCachedAudioBuffers).mockResolvedValueOnce({});
            vi.mocked(downloadProjectFile).mockResolvedValueOnce({ status });

            await expect(exportProjectFile()).resolves.toBe(ending);

            expect(notifyUser).not.toHaveBeenCalledWith(expect.stringContaining('could not be bundled'), 'warning');
        }
    );

    // #6558: the file holds a stale chunk for a plugin whose state could not be read.
    it.each([
        {
            failure: 'a plugin whose state could not be read',
            capture: () => Promise.resolve({ rejectedPlugins: ['serum'] }),
        },
        { failure: 'a capture that threw', capture: () => Promise.reject(new Error('plugin host gone')) },
    ])('writes the file but does not report success after $failure', async ({ capture }) => {
        captureExternalPluginStatesMock.mockImplementationOnce(capture);

        await expect(exportProjectFile()).resolves.toBe('written');

        expect(downloadProjectFile).toHaveBeenCalledTimes(1);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Project exported to "P.sourdaw", but the latest state of one or more plugins could not be read — the file holds their last captured state.',
            'warning'
        );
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
        download.resolve({ status: 'written', fileName: 'P.sourdaw' });
        await expect(exporting).resolves.toBe('written');

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Project exported to "P.sourdaw", but one or more plugins reported changes during export — the file may contain an earlier plugin state.',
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
            'Project exported to "P.sourdaw", but one or more plugins reported changes during export — the file may contain an earlier plugin state.',
            'warning'
        );
    });

    it('reports unavailable originals only after writing playable PCM and its archive marker', async () => {
        seedMissingOriginalExport();

        await exportProjectFile();

        const archive = vi.mocked(downloadProjectFile).mock.calls[0]?.[0].data as ProjectDataWithOriginalMedia;
        expect(archive.audioBuffers?.pcm?.channelData).toEqual(['playable-pcm']);
        expect(archive.originalMedia).toEqual({
            format: 'sourdaw-original-media-v1',
            assets: [],
            unavailable: ['sha256:missing-original'],
        });
        expect(notifyUser).toHaveBeenCalledWith(
            'Project exported to "P.sourdaw" with 1 unavailable original audio file — playable audio is included, but the original source files cannot be recovered from this export.',
            'warning'
        );
        expect(notifyUser).not.toHaveBeenCalledWith(expect.stringContaining('Setlist and Loop Station'), 'info');
        expect(notifyUser).not.toHaveBeenCalledWith(expect.stringContaining('could not be bundled'), 'warning');
    });

    it('does not report unavailable originals when that export is cancelled', async () => {
        seedMissingOriginalExport();
        vi.mocked(downloadProjectFile).mockResolvedValueOnce({ status: 'cancelled' });

        await expect(exportProjectFile()).resolves.toBe('cancelled');

        expect(downloadProjectFile).toHaveBeenCalledTimes(1);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('reports a late plugin edit alongside missing PCM and originals', async () => {
        seedMissingOriginalExport();
        vi.mocked(exportCachedAudioBuffers).mockResolvedValueOnce({});
        vi.mocked(downloadProjectFile).mockImplementationOnce(async () => {
            pluginStateEditCount.record();
            return { status: 'written', fileName: 'P.sourdaw' };
        });

        await exportProjectFile();

        expect(downloadProjectFile).toHaveBeenCalledTimes(1);
        expect(notifyUser).toHaveBeenCalledWith(
            'Project exported to "P.sourdaw", but 1 audio file could not be bundled — the project may not play back correctly on another machine.',
            'warning'
        );
        expect(notifyUser).toHaveBeenCalledWith(
            'Project exported to "P.sourdaw" with 1 unavailable original audio file — the original source files cannot be recovered from this export.',
            'warning'
        );
        expect(notifyUser).toHaveBeenCalledWith(
            'Project exported to "P.sourdaw", but one or more plugins reported changes during export — the file may contain an earlier plugin state.',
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

        await expect(exportProjectFile()).resolves.toBe('refused');

        expect(downloadProjectFile).not.toHaveBeenCalled();
        expect(exportCachedAudioBuffers).not.toHaveBeenCalled();
    });

    it('does not download when CRDT repair becomes required during audio export', async () => {
        let resolveAudioExport!: (buffers: Record<string, never>) => void;
        vi.mocked(exportCachedAudioBuffers).mockReturnValue(
            new Promise<Record<string, never>>((resolve) => {
                resolveAudioExport = resolve;
            })
        );

        const exportPromise = exportProjectFile();
        await vi.waitFor(() => {
            expect(exportCachedAudioBuffers).toHaveBeenCalledTimes(1);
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

        await expect(exportPromise).resolves.toBe('refused');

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
            return Promise.resolve(
                shouldWrite() ? { status: 'written', fileName: 'P.sourdaw' } : { status: 'rejected-stale' }
            );
        });

        await expect(exportProjectFile()).resolves.toBe('refused');

        expect(suppliedShouldWrite).toEqual(expect.any(Function));
        expect(suppliedShouldWrite?.()).toBe(false);
        expect(notifyUser).not.toHaveBeenCalledWith(expect.stringContaining('Setlist and Loop Station'), 'info');
    });

    it('does not announce anything after a plugin edit when the download is cancelled', async () => {
        vi.mocked(downloadProjectFile).mockImplementationOnce(async () => {
            pluginStateEditCount.record();
            return { status: 'cancelled' };
        });

        await expect(exportProjectFile()).resolves.toBe('cancelled');

        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('announces only the repair refusal after a plugin edit when the write is rejected as stale', async () => {
        vi.mocked(downloadProjectFile).mockImplementationOnce(async () => {
            pluginStateEditCount.record();
            return { status: 'rejected-stale' };
        });

        await expect(exportProjectFile()).resolves.toBe('refused');

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Project not exported — the project needs repair first.',
            'error',
            expect.objectContaining({ label: 'Try again' })
        );
    });

    it('reports a failed project-file download without rejecting the export action', async () => {
        const failure = new Error('save dialog failed');
        vi.mocked(downloadProjectFile).mockImplementationOnce(async () => {
            pluginStateEditCount.record();
            throw failure;
        });

        await expect(exportProjectFile()).resolves.toBe('refused');

        expect(logger.error).toHaveBeenCalledTimes(1);
        const loggedError = vi.mocked(logger.error).mock.calls[0]?.[0];
        expect(loggedError).toBeInstanceOf(Error);
        expect(loggedError).toMatchObject({ message: 'Project export failed', cause: failure });
        expect(notifyUser).toHaveBeenCalledTimes(1);
        expect(notifyUser).toHaveBeenCalledWith(
            'Failed to export project',
            'error',
            expect.objectContaining({ label: 'Try again' })
        );
        expect(notifyUser).not.toHaveBeenCalledWith(expect.stringContaining('Setlist and Loop Station'), 'info');
    });
});
