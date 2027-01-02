import { beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { openCachedAudioBufferExport } from '#/modules/AudioEngine/useCases';
import { captureProjectOriginalMedia } from '#/modules/Collaboration/useCases';
import { midiLearnStore } from '#/modules/ControlSurface/stores';
import { settledProjectRevisionMatchesLiveIgnoringSaveWrites } from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { captureWrittenPortableBundle } from '../../../../__tests__/portableBundleTestHelper';
import { CANONICAL_PROJECT_ID_VERSION, type ProjectData, type ProjectTrack } from '../../../../models/ProjectData';
import { ProjectFileTooLargeError } from '../../../../models/ProjectFileTooLargeError';
import { projectOriginalMediaPort } from '../../../../ports/projectOriginalMediaPort';
import { setlistProjection } from '../../../../ports/setlistProjection';
import { downloadProjectFile } from '../../../../repositories/project/downloadProjectFile';
import { projectLoadFailureStore } from '../../../../stores/projectLoadFailureStore';
import { pluginStateEditCount } from '../../saveProject/pluginStateEditCount';
import { cvGateProjection } from '../cvGateProjection';
import { exportProjectFile } from '../exportProjectFile';
import { formatProjectExportTooLargeMessage } from '../formatProjectExportTooLargeMessage';
import { midiLearnProjection } from '../midiLearnProjection';

import type { Track } from '#/modules/Arrangement/stores';
import type { DownloadProjectFileOutcome } from '../../../../repositories/project/downloadProjectFile';

const SETLIST_SENTENCE =
    'Committed Loop Station pads and their audio are included; live Loop Station setup and runtime settings are not.';
const CHANGES_SENTENCE =
    'Changes made during the export are not in it — the file holds the project from when the export began.';
const NOT_READY = 'Project not exported — it is still loading. Try again in a moment.';
const LOAD_FAILED = 'Project not exported — it did not load completely. Reload and try again.';
const NEEDS_REPAIR = 'Project not exported — the project needs repair first.';
const OPENED_ELSEWHERE = 'Project not exported — another project or branch was opened before the file was ready.';
const TOO_LARGE =
    'Project not exported — it holds too much audio for one project file. Save to a project folder instead.';
const FAILED = 'Failed to export project';

const successMessage = (fileName: string): string => `Project exported to "${fileName}". ${SETLIST_SENTENCE}`;

const captureExternalPluginStatesMock = vi.hoisted(() =>
    vi.fn<() => Promise<{ readonly rejectedPlugins: readonly string[] }>>(() =>
        Promise.resolve({ rejectedPlugins: [] })
    )
);
const agentProjectRepairStateStoreMock = vi.hoisted((): { value: unknown } => ({ value: null }));
const branchStoreValue = vi.hoisted(
    (): { activeBranchId: string; branches?: { branchId: string; name: string }[] } => ({
        activeBranchId: 'main',
    })
);
const getBranchesLostOnReplacementMock = vi.hoisted(() =>
    vi.fn<() => ReturnType<typeof import('#/modules/CrdtDocument/useCases').getBranchesLostOnReplacement>>(() => ({
        kept: { branchId: 'main', name: 'Main' },
        lost: [],
    }))
);
const projectState = vi.hoisted(() => ({
    projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
    name: 'P',
    createdAt: 1,
    updatedAt: 1,
    keyRoot: 0,
    scaleName: 'major',
    tuning: { name: '12-TET', frequencies: [] as number[] },
    loading: false,
    identityMigrationPending: false,
}));
const trackStoreMock = vi.hoisted((): { value: { tracks: Track[] } } => ({ value: { tracks: [] } }));
const audioRuntime = vi.hoisted(() => ({
    exportBuffers: vi.fn<() => Promise<Record<string, unknown>>>(),
    release: vi.fn(),
    openedBufferIds: [] as string[][],
    changedSinceSnapshot: { value: false },
}));

vi.mock('../../../../repositories/project/downloadProjectFile', () => ({
    downloadProjectFile: vi.fn(() => Promise.resolve({ status: 'written' as const, fileName: 'P.sourdaw' })),
}));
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
    branchStore: {
        get value() {
            return branchStoreValue;
        },
    },
}));
vi.mock('#/modules/Collaboration/useCases', () => ({
    captureProjectOriginalMedia: vi.fn<() => Promise<{ media: Map<string, Blob>; unavailable: string[] }>>(() => {
        throw new Error('Unexpected original media capture in this fixture');
    }),
}));
vi.mock('#/modules/CrdtDocument/useCases', () => ({
    captureProjectRevision: vi.fn(() => 'export-revision'),
    DOC_PREFIX_ROOT: 'root',
    getBranchesLostOnReplacement: getBranchesLostOnReplacementMock,
    getCrdtDoc: () => undefined,
    exportRootCrdtDocument: vi.fn(() => new Uint8Array([0x85, 0x6f, 0x4a, 0x83, 1, 2])),
    settledProjectRevisionMatchesLiveIgnoringSaveWrites: vi.fn(() => !audioRuntime.changedSinceSnapshot.value),
}));
vi.mock('#/modules/Routing/useCases', () => ({ getAllSidechainRoutes: () => [] }));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    openCachedAudioBufferExport: vi.fn(({ bufferIds }: { bufferIds: string[] }) => {
        audioRuntime.openedBufferIds.push([...bufferIds]);
        return {
            exportBuffers: () => audioRuntime.exportBuffers(),
            release: audioRuntime.release,
        };
    }),
    isMidiTransformDevice: (deviceType: string) => deviceType === 'yeast',
}));

const { mixerSnapshotStoreMock, savedMixerSnapshots } = vi.hoisted(() => {
    const savedMixerSnapshots = {
        snapshots: [
            {
                id: 'mix-bridge',
                name: 'Bridge',
                createdAt: 4,
                channels: [{ trackId: 'master', gain: 0.7, pan: 10, muted: false, soloed: true }],
            },
        ],
    };
    return { mixerSnapshotStoreMock: { value: structuredClone(savedMixerSnapshots) }, savedMixerSnapshots };
});
vi.mock('#/modules/Arrangement/stores', () => ({
    // `subscribe` is required: loading the real Yeast stores module
    // subscribes to the track store at import time.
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
            return projectState;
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
    audioRuntime.exportBuffers.mockResolvedValue({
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

function requireRepair(): void {
    agentProjectRepairStateStoreMock.value = {
        audioGraphValid: true,
        detectedRevision: 'repair-required',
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
}

// The composition root's MIDI learn projection over the live store, and a
// CV/gate projection holding no outputs: the registrar itself cannot load
// while whole module barrels are mocked.
midiLearnProjection.configure({ readMidiLearn: () => midiLearnStore.value });
setlistProjection.configure({ readSetlist: () => null });
cvGateProjection.configure({ readCvGate: () => null });

describe('exportProjectFile', () => {
    beforeEach(() => {
        projectOriginalMediaPort.configure({
            capture: captureProjectOriginalMedia,
            restore: async () => undefined,
            activate: async () => undefined,
        });
        agentProjectRepairStateStoreMock.value = null;
        branchStoreValue.activeBranchId = 'main';
        delete branchStoreValue.branches;
        getBranchesLostOnReplacementMock.mockReturnValue({
            kept: { branchId: 'main', name: 'Main' },
            lost: [],
        });
        projectState.projectId = 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa';
        projectState.name = 'P';
        projectState.createdAt = 1;
        projectState.loading = false;
        projectState.identityMigrationPending = false;
        projectLoadFailureStore.set(null);
        audioRuntime.changedSinceSnapshot.value = false;
        vi.mocked(settledProjectRevisionMatchesLiveIgnoringSaveWrites).mockClear();
        audioRuntime.openedBufferIds.length = 0;
        vi.mocked(downloadProjectFile).mockClear();
        vi.mocked(downloadProjectFile).mockImplementation(() =>
            Promise.resolve({ status: 'written', fileName: 'P.sourdaw' })
        );
        vi.mocked(logger.error).mockClear();
        vi.mocked(logger.warn).mockClear();
        vi.mocked(notifyUser).mockClear();
        vi.mocked(openCachedAudioBufferExport).mockClear();
        audioRuntime.exportBuffers.mockReset();
        audioRuntime.exportBuffers.mockResolvedValue({});
        audioRuntime.release.mockClear();
        captureExternalPluginStatesMock.mockClear();
        trackStoreMock.value = { tracks: [] };
        mixerSnapshotStoreMock.value = structuredClone(savedMixerSnapshots);
    });

    it.each([
        { state: 'loading', message: NOT_READY },
        { state: 'failed', message: LOAD_FAILED },
    ] as const)('does not capture or export when the project is $state and says why', async ({ state, message }) => {
        if (state === 'loading') {
            projectState.loading = true;
        } else {
            projectLoadFailureStore.set({ message: 'failed', projectName: 'project' });
        }

        await expect(exportProjectFile()).resolves.toBe('refused');

        expect(captureExternalPluginStatesMock).not.toHaveBeenCalled();
        expect(openCachedAudioBufferExport).not.toHaveBeenCalled();
        expect(downloadProjectFile).not.toHaveBeenCalled();
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(message, 'error');
    });

    it('does not read project audio if loading starts during plugin capture', async () => {
        const capture = Promise.withResolvers<{ readonly rejectedPlugins: readonly string[] }>();
        captureExternalPluginStatesMock.mockReturnValueOnce(capture.promise);
        const exporting = exportProjectFile();
        projectState.loading = true;
        capture.resolve({ rejectedPlugins: [] });

        await expect(exporting).resolves.toBe('refused');

        expect(openCachedAudioBufferExport).not.toHaveBeenCalled();
        expect(downloadProjectFile).not.toHaveBeenCalled();
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(NOT_READY, 'error');
    });

    it('writes the canonical-ID version with mixer snapshots and discloses the live-only setup', async () => {
        pluginStateEditCount.record();

        await expect(exportProjectFile()).resolves.toBe('written');

        expect(downloadProjectFile).toHaveBeenCalledTimes(1);
        const captured = await captureWrittenPortableBundle(
            vi.mocked(downloadProjectFile).mock.calls[0]![0].writeBundle
        );
        expect(captured.entryOrder.at(-1)).toBe('manifest.json');
        expect(captured.snapshot.version).toBe(CANONICAL_PROJECT_ID_VERSION);
        expect(captured.snapshot.mixerSnapshots).toEqual(savedMixerSnapshots);
        expect(captured.snapshot.audioBuffers).toBeUndefined();
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(successMessage('P.sourdaw'), 'info');
    });

    it('opens the export hold for every buffer the snapshot references', async () => {
        seedMissingOriginalExport();

        await exportProjectFile();

        expect(audioRuntime.openedBufferIds).toEqual([['pcm']]);
        expect(audioRuntime.release).toHaveBeenCalledTimes(1);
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

        await expect(exportProjectFile()).resolves.toBe('written');

        expect(downloadProjectFile).toHaveBeenCalledTimes(1);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Project exported to "P.sourdaw", but the latest state of one or more plugins could not be read — the file holds their last captured state.',
            'warning'
        );
        expect(notifyUser).not.toHaveBeenCalledWith(expect.stringContaining(SETLIST_SENTENCE), 'info');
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

        const captured = await captureWrittenPortableBundle(
            vi.mocked(downloadProjectFile).mock.calls[0]![0].writeBundle
        );
        expect(captured.manifest.assets).toHaveLength(1);
        expect(captured.manifest.assets[0]?.bufferIds).toEqual(['pcm']);
        expect(captured.manifest.unavailableOriginals).toEqual([MISSING_ORIGINAL_HASH]);
        expect(notifyUser).toHaveBeenCalledWith(
            'Project exported to "P.sourdaw" with 1 unavailable original audio file — playable audio is included, but the original source files cannot be recovered from this export.',
            'warning'
        );
        expect(notifyUser).not.toHaveBeenCalledWith(expect.stringContaining(SETLIST_SENTENCE), 'info');
        expect(notifyUser).not.toHaveBeenCalledWith(expect.stringContaining('could not be bundled'), 'warning');
    });

    it('does not report unavailable originals when that export is cancelled', async () => {
        seedMissingOriginalExport();
        vi.mocked(downloadProjectFile).mockResolvedValueOnce({ status: 'cancelled' });

        await expect(exportProjectFile()).resolves.toBe('cancelled');

        expect(downloadProjectFile).toHaveBeenCalledTimes(1);
        expect(notifyUser).not.toHaveBeenCalled();
        expect(audioRuntime.release).toHaveBeenCalledTimes(1);
    });

    it('reports a late plugin edit alongside missing PCM and originals', async () => {
        seedMissingOriginalExport();
        audioRuntime.exportBuffers.mockResolvedValueOnce({});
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
        requireRepair();

        await expect(exportProjectFile()).resolves.toBe('refused');

        expect(downloadProjectFile).not.toHaveBeenCalled();
        expect(openCachedAudioBufferExport).not.toHaveBeenCalled();
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(NEEDS_REPAIR, 'error');
    });

    it('does not download when CRDT repair becomes required during audio export', async () => {
        seedMissingOriginalExport();
        vi.mocked(captureProjectOriginalMedia).mockReset();
        const audio = Promise.withResolvers<Record<string, never>>();
        audioRuntime.exportBuffers.mockReturnValue(audio.promise);

        const exporting = exportProjectFile();
        await vi.waitFor(() => expect(audioRuntime.exportBuffers).toHaveBeenCalledTimes(1));
        requireRepair();
        audio.resolve({});

        await expect(exporting).resolves.toBe('refused');

        expect(downloadProjectFile).not.toHaveBeenCalled();
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(NEEDS_REPAIR, 'error');
    });

    it('passes a live repair-state authority predicate to the download boundary', async () => {
        let suppliedShouldWrite: (() => boolean) | undefined;
        vi.mocked(downloadProjectFile).mockImplementationOnce(({ shouldWrite }) => {
            suppliedShouldWrite = shouldWrite;
            requireRepair();
            return Promise.resolve(
                shouldWrite() ? { status: 'written', fileName: 'P.sourdaw' } : { status: 'rejected-stale' }
            );
        });

        await expect(exportProjectFile()).resolves.toBe('refused');

        expect(suppliedShouldWrite).toEqual(expect.any(Function));
        expect(suppliedShouldWrite?.()).toBe(false);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(NEEDS_REPAIR, 'error');
        expect(notifyUser).not.toHaveBeenCalledWith(expect.stringContaining(SETLIST_SENTENCE), 'info');
    });

    it('does not announce anything after a plugin edit when the download is cancelled', async () => {
        vi.mocked(downloadProjectFile).mockImplementationOnce(async () => {
            pluginStateEditCount.record();
            return { status: 'cancelled' };
        });

        await expect(exportProjectFile()).resolves.toBe('cancelled');

        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('maps a rejected-stale write back to the project-changed refusal', async () => {
        vi.mocked(downloadProjectFile).mockImplementationOnce(async () => {
            pluginStateEditCount.record();
            branchStoreValue.activeBranchId = 'other';
            return { status: 'rejected-stale' };
        });

        await expect(exportProjectFile()).resolves.toBe('refused');

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(OPENED_ELSEWHERE, 'error');
    });

    it('writes the start snapshot and says so after an ordinary edit during audio packing', async () => {
        const audio = Promise.withResolvers<Record<string, never>>();
        audioRuntime.exportBuffers.mockReturnValue(audio.promise);

        const exporting = exportProjectFile();
        await vi.waitFor(() => expect(audioRuntime.exportBuffers).toHaveBeenCalledTimes(1));
        projectState.name = 'Renamed later';
        mixerSnapshotStoreMock.value.snapshots.length = 0;
        audioRuntime.changedSinceSnapshot.value = true;
        audio.resolve({});

        await expect(exporting).resolves.toBe('written');

        const captured = await captureWrittenPortableBundle(
            vi.mocked(downloadProjectFile).mock.calls[0]![0].writeBundle
        );
        expect(captured.snapshot.meta.name).toBe('P');
        expect(captured.snapshot.mixerSnapshots).toEqual(savedMixerSnapshots);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            `${successMessage('P.sourdaw')} ${CHANGES_SENTENCE}`,
            'info'
        );
    });

    it('still announces the written file when the post-write revision check fails', async () => {
        vi.mocked(settledProjectRevisionMatchesLiveIgnoringSaveWrites).mockImplementationOnce(() => {
            throw new Error('Automerge storage flush failed');
        });

        await expect(exportProjectFile()).resolves.toBe('written');

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            `${successMessage('P.sourdaw')} ${CHANGES_SENTENCE}`,
            'info'
        );
        expect(notifyUser).not.toHaveBeenCalledWith(FAILED, 'error');
        expect(logger.error).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledTimes(1);
    });

    it('reports that changes may be missing when another branch opens during the download', async () => {
        vi.mocked(downloadProjectFile).mockImplementationOnce(async () => {
            branchStoreValue.activeBranchId = 'other';
            return { status: 'written', fileName: 'P.sourdaw' };
        });

        await expect(exportProjectFile()).resolves.toBe('written');

        expect(settledProjectRevisionMatchesLiveIgnoringSaveWrites).not.toHaveBeenCalled();
        expect(logger.error).not.toHaveBeenCalled();
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            `${successMessage('P.sourdaw')} ${CHANGES_SENTENCE}`,
            'info'
        );
    });

    it('writes no file and says another project or branch opened when that happens while audio is packed', async () => {
        const audio = Promise.withResolvers<Record<string, never>>();
        audioRuntime.exportBuffers.mockReturnValue(audio.promise);

        const exporting = exportProjectFile();
        await vi.waitFor(() => expect(audioRuntime.exportBuffers).toHaveBeenCalledTimes(1));
        branchStoreValue.activeBranchId = 'other';
        audio.resolve({});

        await expect(exporting).resolves.toBe('refused');

        expect(downloadProjectFile).not.toHaveBeenCalled();
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(OPENED_ELSEWHERE, 'error');
    });

    it('reports a failed project-file download without rejecting the export action', async () => {
        seedMissingOriginalExport();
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
        expect(notifyUser).toHaveBeenCalledWith(FAILED, 'error');
        expect(notifyUser).not.toHaveBeenCalledWith(expect.stringContaining(SETLIST_SENTENCE), 'info');
        expect(audioRuntime.release).toHaveBeenCalledTimes(1);
    });

    it('says the project holds too much for one file when its download rejects as too large', async () => {
        const tooLarge = new ProjectFileTooLargeError('bundle exceeds limit');
        vi.mocked(downloadProjectFile).mockRejectedValueOnce(tooLarge);

        await expect(exportProjectFile()).resolves.toBe('refused');

        expect(logger.error).toHaveBeenCalledTimes(1);
        expect(vi.mocked(logger.error).mock.calls[0]?.[0]).toMatchObject({
            message: 'Project export failed',
            cause: tooLarge,
        });
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(TOO_LARGE, 'error');
    });

    it('reports project total size, browser 2 GiB limit, largest recording, and folder option on in-memory download limit', async () => {
        const track: Track = {
            id: 'track-main',
            name: 'Guitars',
            kind: 'audio',
            muted: false,
            soloed: false,
            armed: false,
            gain: 0.8,
            pan: 0,
            color: '#fff',
            clips: [
                {
                    id: 'clip-small',
                    trackId: 'track-main',
                    name: 'Click',
                    startBeat: 0,
                    endBeat: 4,
                    type: 'audio',
                    audioBufferId: 'buf-small',
                    fadeInBeats: 0,
                    fadeOutBeats: 0,
                    gain: 1,
                    color: '#fff',
                    locked: false,
                    muted: false,
                },
                {
                    id: 'clip-large',
                    trackId: 'track-main',
                    name: 'Guitar Lead',
                    startBeat: 0,
                    endBeat: 120,
                    type: 'audio',
                    audioBufferId: 'buf-large',
                    fadeInBeats: 0,
                    fadeOutBeats: 0,
                    gain: 1,
                    color: '#fff',
                    locked: false,
                    muted: false,
                },
            ],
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
        trackStoreMock.value = { tracks: [track] };
        // Put the smaller buffer first to ensure selection picks largest by bytes, not order.
        audioRuntime.exportBuffers.mockResolvedValueOnce({
            'buf-small': {
                sampleRate: 48_000,
                numberOfChannels: 1,
                length: 48_000 * 10,
                readChannelSlice: () => new Float32Array(0),
            },
            'buf-large': {
                sampleRate: 48_000,
                numberOfChannels: 2,
                length: 48_000 * 25 * 60,
                readChannelSlice: () => new Float32Array(0),
            },
            'buf-medium': {
                sampleRate: 48_000,
                numberOfChannels: 2,
                length: 48_000 * 60,
                readChannelSlice: () => new Float32Array(0),
            },
        });
        const limitBytes = 2 * 1024 * 1024 * 1024;
        vi.mocked(downloadProjectFile).mockRejectedValueOnce(
            new ProjectFileTooLargeError('exceeds 2 GiB', {
                reason: 'in-memory-download',
                limitBytes,
            })
        );

        await expect(exportProjectFile()).resolves.toBe('refused');

        expect(notifyUser).toHaveBeenCalledTimes(1);
        const [message, level] = vi.mocked(notifyUser).mock.calls[0]!;
        expect(level).toBe('error');
        expect(message).toContain('2 GiB');
        expect(message).toContain('Guitar Lead');
        expect(message).toContain('25 min');
        expect(message).toContain('549.3 MiB');
        expect(message).toContain('573.1 MiB');
        expect(message).not.toContain('Click');
        expect(message).toContain('Save to a project folder instead.');
    });

    it.each([
        Object.assign(new Error('No space left on device'), { code: 'ENOSPC' }),
        Object.assign(new Error('The quota has been exceeded'), { name: 'QuotaExceededError' }),
        new Error('There is not enough space on the disk. (os error 112)'),
    ])('reports total size, largest recording, and folder option on storage space error (%s)', async (diskError) => {
        const track: Track = {
            id: 'track-rec',
            name: 'Vocals',
            kind: 'audio',
            muted: false,
            soloed: false,
            armed: false,
            gain: 0.8,
            pan: 0,
            color: '#fff',
            clips: [
                {
                    id: 'clip-vocal',
                    trackId: 'track-rec',
                    name: 'Chorus Vocal',
                    startBeat: 0,
                    endBeat: 16,
                    type: 'audio',
                    audioBufferId: 'buf-vocal',
                    fadeInBeats: 0,
                    fadeOutBeats: 0,
                    gain: 1,
                    color: '#fff',
                    locked: false,
                    muted: false,
                },
            ],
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
        trackStoreMock.value = { tracks: [track] };
        audioRuntime.exportBuffers.mockResolvedValueOnce({
            'buf-vocal': {
                sampleRate: 48_000,
                numberOfChannels: 1,
                length: 48_000 * 45,
                readChannelSlice: () => new Float32Array(0),
            },
        });
        vi.mocked(downloadProjectFile).mockRejectedValueOnce(diskError);

        await expect(exportProjectFile()).resolves.toBe('refused');

        expect(notifyUser).toHaveBeenCalledTimes(1);
        const [message, level] = vi.mocked(notifyUser).mock.calls[0]!;
        expect(level).toBe('error');
        expect(message).toContain('disk or storage space');
        expect(message).toContain('Chorus Vocal');
        expect(message).toContain('8.2 MiB');
        expect(message).toContain('45 s');
        expect(message).toContain('Save to a project folder instead.');
    });

    it('reports project-metadata-limit with actualBytes when metadata exceeds limit', async () => {
        trackStoreMock.value = {
            tracks: [
                {
                    id: 'track-meta',
                    name: 'Synth',
                    kind: 'audio',
                    muted: false,
                    soloed: false,
                    armed: false,
                    gain: 0.8,
                    pan: 0,
                    color: '#fff',
                    clips: [
                        {
                            id: 'clip-synth',
                            trackId: 'track-meta',
                            name: 'Pad',
                            startBeat: 0,
                            endBeat: 4,
                            type: 'audio',
                            audioBufferId: 'buf-pad',
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                            gain: 1,
                            color: '#fff',
                            locked: false,
                            muted: false,
                        },
                    ],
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
                },
            ],
        };
        audioRuntime.exportBuffers.mockResolvedValueOnce({
            'buf-pad': {
                sampleRate: 48_000,
                numberOfChannels: 1,
                length: 48_000 * 5,
                readChannelSlice: () => new Float32Array(0),
            },
        });
        vi.mocked(downloadProjectFile).mockRejectedValueOnce(
            new ProjectFileTooLargeError('snapshot too large', {
                reason: 'project-metadata-limit',
                limitBytes: 64 * 1024 * 1024,
                actualBytes: 65 * 1024 * 1024,
            })
        );

        await expect(exportProjectFile()).resolves.toBe('refused');

        const [message, level] = vi.mocked(notifyUser).mock.calls[0]!;
        expect(level).toBe('error');
        expect(message).toContain('65 MiB');
        expect(message).toContain('64 MiB');
        expect(message).toContain('project metadata exceeds');
        expect(message).toContain('Pad');
        expect(message).toContain('Save to a project folder instead.');
    });

    it('reports entry-count-limit and single-recording-wav-limit clearly and handles partial tracks in formatter', async () => {
        const track: Track = {
            id: 'track-partial',
            name: 'Bass',
            kind: 'audio',
            muted: false,
            soloed: false,
            armed: false,
            gain: 0.8,
            pan: 0,
            color: '#fff',
            clips: [
                {
                    id: 'clip-bass',
                    trackId: 'track-partial',
                    name: 'Long Bass Take',
                    startBeat: 0,
                    endBeat: 16,
                    type: 'audio',
                    audioBufferId: 'buf-bass',
                    fadeInBeats: 0,
                    fadeOutBeats: 0,
                    gain: 1,
                    color: '#fff',
                    locked: false,
                    muted: false,
                },
            ],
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
        trackStoreMock.value = { tracks: [track] };
        audioRuntime.exportBuffers.mockResolvedValueOnce({
            'buf-bass': {
                sampleRate: 48_000,
                numberOfChannels: 1,
                length: 48_000 * 120,
                readChannelSlice: () => new Float32Array(0),
            },
        });
        vi.mocked(downloadProjectFile).mockRejectedValueOnce(
            new ProjectFileTooLargeError('too many entries', { reason: 'entry-count-limit' })
        );

        await expect(exportProjectFile()).resolves.toBe('refused');

        const [entryMessage, entryLevel] = vi.mocked(notifyUser).mock.calls[0]!;
        expect(entryLevel).toBe('error');
        expect(entryMessage).toContain('too many files for one project file');
        expect(entryMessage).toContain('Long Bass Take');
        expect(entryMessage).toContain('Save to a project folder instead.');

        vi.mocked(notifyUser).mockClear();
        audioRuntime.exportBuffers.mockResolvedValueOnce({
            'buf-bass': {
                sampleRate: 48_000,
                numberOfChannels: 1,
                length: 48_000 * 120,
                readChannelSlice: () => new Float32Array(0),
            },
        });
        vi.mocked(downloadProjectFile).mockRejectedValueOnce(
            new ProjectFileTooLargeError('wav limit', {
                reason: 'single-recording-wav-limit',
                limitBytes: 0xffffffff,
            })
        );

        await expect(exportProjectFile()).resolves.toBe('refused');

        const [wavMessage, wavLevel] = vi.mocked(notifyUser).mock.calls[0]!;
        expect(wavLevel).toBe('error');
        expect(wavMessage).toContain('4 GiB WAV file limit');
        expect(wavMessage).toContain('Long Bass Take');
        expect(wavMessage).toContain('Save to a project folder instead.');

        // Partial runtime snapshot missing optional/nested fields never crashes formatter.
        const partialTrack: ProjectTrack = {
            ...structuredClone(track),
            clips: track.clips.map((clip) => ({
                ...clip,
                bufferId: clip.audioBufferId,
            })),
        };
        const partialSnapshot: ProjectData = {
            version: 2,
            meta: {
                projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
                name: 'Partial',
                createdAt: 1,
                updatedAt: 1,
                keyRoot: 0,
                scaleName: 'major',
                tuning: { name: '12-TET', frequencies: [] },
            },
            transport: {
                tempo: 120,
                timeSignatureNumerator: 4,
                timeSignatureDenominator: 4,
                loopStart: 0,
                loopEnd: 16,
                isLooping: false,
                metronomeEnabled: false,
                metronomeVolume: 0.5,
                punchInEnabled: false,
                punchInBeat: 0,
                punchOutBeat: 0,
                countInEnabled: false,
                countInBars: 1,
                preRollEnabled: false,
                preRollBars: 1,
                masterGain: 1,
            },
            arrangement: { tracks: [partialTrack] },
            automation: { lanes: [] },
            mixer: { master: { gain: 1, pan: 0 }, buses: [] },
            midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
            markers: [],
            history: { checkpoints: [] },
        };
        Reflect.deleteProperty(partialSnapshot.arrangement.tracks[0]!, 'freezeState');
        Reflect.deleteProperty(partialSnapshot.arrangement.tracks[0]!, 'alternatives');
        const formatted = formatProjectExportTooLargeMessage({
            error: new ProjectFileTooLargeError('too many', { reason: 'entry-count-limit' }),
            isDiskSpaceError: false,
            snapshot: partialSnapshot,
            audioBuffers: {
                'buf-bass': {
                    sampleRate: 48_000,
                    numberOfChannels: 1,
                    length: 48_000 * 120,
                    readChannelSlice: () => new Float32Array(0),
                },
            },
        });
        expect(formatted).toContain('Long Bass Take');
        expect(formatted).toContain('too many files for one project file');
    });

    it('warns in the singular when one other branch exists', async () => {
        branchStoreValue.activeBranchId = 'dub';
        branchStoreValue.branches = [
            { branchId: 'main', name: 'Main' },
            { branchId: 'dub', name: 'Dub' },
        ];
        getBranchesLostOnReplacementMock.mockReturnValue({
            kept: { branchId: 'dub', name: 'Dub' },
            lost: [{ branchId: 'main', name: 'Main' }],
        });

        await expect(exportProjectFile()).resolves.toBe('written');

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Project exported to "P.sourdaw", but only the open branch "Dub" was exported — 1 other branch was not included.',
            'warning'
        );
    });

    it('warns in the plural when multiple other branches exist', async () => {
        branchStoreValue.activeBranchId = 'main';
        branchStoreValue.branches = [
            { branchId: 'main', name: 'Main' },
            { branchId: 'dub', name: 'Dub' },
            { branchId: 'live', name: 'Live' },
        ];
        getBranchesLostOnReplacementMock.mockReturnValue({
            kept: { branchId: 'main', name: 'Main' },
            lost: [
                { branchId: 'dub', name: 'Dub' },
                { branchId: 'live', name: 'Live' },
            ],
        });

        await expect(exportProjectFile()).resolves.toBe('written');

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Project exported to "P.sourdaw", but only the open branch "Main" was exported — 2 other branches were not included.',
            'warning'
        );
    });

    it('does not warn when only temporary preview branches are excluded by getBranchesLostOnReplacement', async () => {
        branchStoreValue.activeBranchId = 'main';
        branchStoreValue.branches = [
            { branchId: 'main', name: 'Main' },
            { branchId: 'preview', name: 'Drum Preview' },
        ];
        getBranchesLostOnReplacementMock.mockReturnValue({
            kept: { branchId: 'main', name: 'Main' },
            lost: [],
        });

        await expect(exportProjectFile()).resolves.toBe('written');

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(successMessage('P.sourdaw'), 'info');
    });
});
