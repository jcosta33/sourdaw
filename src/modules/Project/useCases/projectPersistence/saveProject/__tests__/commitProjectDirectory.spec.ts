import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CURRENT_PROJECT_VERSION, type ProjectData } from '../../../../models/ProjectData';
import { commitProjectDirectory } from '../commitProjectDirectory';

const PROJECT_ID = '11111111-2222-4333-8444-555555555555';

const mocks = vi.hoisted(() => ({
    branchStoreValue: null as unknown,
    projectDirectoryWrite: vi.fn<(...args: unknown[]) => Promise<void>>(),
    bindProjectDirectoryRoot: vi.fn<() => Promise<void>>(),
    openProjectDirectory: vi.fn<() => Promise<FileSystemDirectoryHandle>>(),
}));

vi.mock('#/modules/CrdtDocument/stores', () => ({
    branchStore: {
        get value() {
            return mocks.branchStoreValue;
        },
    },
}));

vi.mock('#/modules/CrdtDocument/useCases', () => ({
    exportSdawFile: () => new Blob([new Uint8Array([1, 2, 3])]),
}));

vi.mock('../../../../ports/projectOriginalMediaPort', () => ({
    projectOriginalMediaPort: {
        capture: vi.fn(() => Promise.resolve({ media: new Map(), unavailable: [] })),
    },
}));

vi.mock('../collectProjectDirectoryPcm', () => ({
    collectProjectDirectoryPcm: vi.fn(() => Promise.resolve(new Map())),
}));

vi.mock('../../../../repositories/project/projectDirectory', () => ({
    projectDirectory: {
        write: mocks.projectDirectoryWrite,
    },
}));

vi.mock('../../../../repositories/project/projectDirectoryBinding', () => ({
    projectDirectoryBinding: {
        bindProjectDirectoryRoot: mocks.bindProjectDirectoryRoot,
        loadProjectDirectoryRoot: vi.fn(() => Promise.resolve(null)),
        openProjectDirectory: mocks.openProjectDirectory,
    },
}));

function makeBuiltData() {
    const data: ProjectData = {
        version: CURRENT_PROJECT_VERSION,
        meta: {
            projectId: PROJECT_ID,
            name: 'Folder Song',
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
            loopEnd: 4,
            isLooping: false,
            metronomeEnabled: false,
            metronomeVolume: 0.8,
            punchInEnabled: false,
            punchInBeat: 0,
            punchOutBeat: 4,
            countInEnabled: false,
            countInBars: 1,
            preRollEnabled: false,
            preRollBars: 0,
            masterGain: 1,
        },
        arrangement: { tracks: [] },
        automation: { lanes: [] },
        midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
        mixer: { master: { gain: 0.8, pan: 0 }, buses: [] },
        markers: [],
        history: { checkpoints: [] },
    };
    return {
        data,
        missingBufferCount: 0,
        requiredAudioBufferIds: [],
        snapshotRevision: 'rev-1',
    };
}

describe('commitProjectDirectory branch persistence', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        const rootHandle = { kind: 'directory', name: 'ProjectFolder' } as unknown as FileSystemDirectoryHandle;
        mocks.openProjectDirectory.mockResolvedValue(rootHandle);
        mocks.projectDirectoryWrite.mockResolvedValue(undefined);
        mocks.bindProjectDirectoryRoot.mockResolvedValue(undefined);
    });

    it('serializes branchStore.value when present and passes undefined when null', async () => {
        const rootHandle = { kind: 'directory', name: 'ProjectFolder' } as unknown as FileSystemDirectoryHandle;
        const forkedBranchState = {
            activeBranchId: 'dub',
            branches: [
                {
                    branchId: 'main',
                    name: 'Main',
                    rootDocId: 'branch_main',
                    sourceBranchId: null,
                    createdAt: 1,
                    createdFromHeads: [],
                    note: '',
                },
                {
                    branchId: 'dub',
                    name: 'Dub',
                    rootDocId: 'branch_dub',
                    sourceBranchId: 'main',
                    createdAt: 2,
                    createdFromHeads: [],
                    note: '',
                },
            ],
        };
        mocks.branchStoreValue = forkedBranchState;

        await expect(
            commitProjectDirectory({
                projectId: PROJECT_ID,
                createdAt: 1,
                recentKey: 'recent:1',
                selectedRoot: Promise.resolve(rootHandle),
                requireFolderSelection: true,
                built: makeBuiltData(),
                assertSnapshotContinuation: () => undefined,
            })
        ).resolves.toBe('written');

        expect(mocks.projectDirectoryWrite).toHaveBeenLastCalledWith(
            expect.objectContaining({
                projectId: PROJECT_ID,
                branches: JSON.stringify(forkedBranchState),
            })
        );

        mocks.branchStoreValue = null;
        await expect(
            commitProjectDirectory({
                projectId: PROJECT_ID,
                createdAt: 1,
                recentKey: 'recent:1',
                selectedRoot: Promise.resolve(rootHandle),
                requireFolderSelection: true,
                built: makeBuiltData(),
                assertSnapshotContinuation: () => undefined,
            })
        ).resolves.toBe('written');

        expect(mocks.projectDirectoryWrite).toHaveBeenLastCalledWith(
            expect.objectContaining({
                projectId: PROJECT_ID,
                branches: undefined,
            })
        );
    });
});
