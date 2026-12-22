import { beforeEach, describe, expect, it, vi } from 'vitest';

import { trackCommands } from '../TrackCommands';

const executeUserAppAction = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const { mockRemoveTrack } = vi.hoisted(() => ({
    mockRemoveTrack: vi.fn(),
}));
const { mockTrackStore, mockClipSelectionStore, mockGetSelectedTrackId } = vi.hoisted(() => {
    const mockTrackStore: {
        value: {
            tracks: Array<{
                id: string;
                name: string;
                kind: string;
                parentId: string | null;
                clips: Array<{ id: string }>;
                groupId: string | null | undefined;
                frozen: boolean;
                freezeState: {
                    status: string;
                    frozenBufferId?: string;
                    freezeId?: string;
                    renderedAt?: number;
                };
            }>;
            selectedTrackId: string | null;
        };
    } = {
        value: {
            tracks: [
                {
                    id: 't1',
                    name: 'Track 1',
                    kind: 'audio',
                    parentId: null,
                    clips: [],
                    groupId: 'grp-1',
                    frozen: true,
                    freezeState: { status: 'frozen', frozenBufferId: 'buffer-1', freezeId: 'take-1', renderedAt: 123 },
                },
            ],
            selectedTrackId: 't1',
        },
    };
    const mockClipSelectionStore: {
        value: {
            selectedClipId: string | null;
            selectedClipIds: string[];
            marqueeSelection: { startBeat: number; endBeat: number; trackIds: string[] } | null;
        };
    } = {
        value: {
            selectedClipId: null,
            selectedClipIds: [],
            marqueeSelection: null,
        },
    };
    return {
        mockTrackStore,
        mockClipSelectionStore,
        mockGetSelectedTrackId: vi.fn<() => string | null>(() => 't1'),
    };
});
const { mockConfirmUser, mockNotifyUser } = vi.hoisted(() => ({
    mockConfirmUser: vi.fn<() => Promise<boolean>>(),
    mockNotifyUser: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction,
}));
vi.mock('#/modules/Arrangement/useCases', () => ({
    removeTrack: mockRemoveTrack,
}));
vi.mock('#/modules/Arrangement/stores', () => ({
    trackStore: mockTrackStore,
    clipSelectionStore: mockClipSelectionStore,
    resolveEligibleClipWriteTarget: vi.fn(() => ({ status: 'eligible', trackId: 't1' })),
}));
vi.mock('#/modules/Project/useCases', () => ({
    captureProjectTransitionAuthority: vi.fn(() => ({ isCurrent: () => true })),
}));
vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: mockConfirmUser }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mockNotifyUser }));
vi.mock('#/utils/Notification/promptUser', () => ({ promptUser: vi.fn() }));
vi.mock('../../selectionHelpers/getSelectedTrackId', () => ({
    getSelectedTrackId: () => mockGetSelectedTrackId(),
}));

function runAction(id: string): void {
    const cmd = trackCommands.find((c) => c.id === id);
    if (!cmd) {
        throw new Error(`Command ${id} not found`);
    }
    if (typeof cmd.action !== 'function') {
        throw new TypeError(`Command ${id} action is not callable`);
    }
    cmd.action();
}

function flush(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('trackCommands — guarded action commands', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockTrackStore.value.selectedTrackId = 't1';
        mockClipSelectionStore.value = { selectedClipId: null, selectedClipIds: [], marqueeSelection: null };
        mockGetSelectedTrackId.mockReturnValue('t1');
        mockConfirmUser.mockReset().mockResolvedValue(false);
        executeUserAppAction.mockReset().mockResolvedValue(undefined);
    });

    it('duplicate-track dispatches the duplicateTrack action with the selected trackId', () => {
        runAction('duplicate-track');
        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'duplicateTrack', payload: { trackId: 't1' } });
    });

    it('duplicate-track does nothing when no track is selected', () => {
        mockGetSelectedTrackId.mockReturnValue(null);
        runAction('duplicate-track');
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('delete-track dispatches the registered removeTrack action with the selected trackId', () => {
        runAction('delete-track');
        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'removeTrack', payload: { trackId: 't1' } });
        expect(mockRemoveTrack).not.toHaveBeenCalled();
    });

    it('freeze-track dispatches freezeTrack action', async () => {
        runAction('freeze-track');
        await flush();
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'freezeTrack',
            payload: { trackId: 't1' },
        });
    });

    it('unfreeze-track dispatches unfreezeTrack action', async () => {
        runAction('unfreeze-track');
        await flush();
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'unfreezeTrack',
            payload: { trackId: 't1' },
        });
    });

    it('flatten-track waits for the named destructive confirmation and dispatches nothing on cancellation', async () => {
        const decision = Promise.withResolvers<boolean>();
        mockConfirmUser.mockReturnValue(decision.promise);
        runAction('flatten-track');

        expect(mockConfirmUser).toHaveBeenCalledExactlyOnceWith({
            title: 'Flatten "Track 1"?',
            message:
                'Flatten replaces the editable clips and devices with one rendered audio clip. Undo before leaving this project if you want the originals back.',
            confirmLabel: 'Flatten',
            cancelLabel: 'Cancel',
            variant: 'danger',
        });
        expect(executeUserAppAction).not.toHaveBeenCalled();
        decision.resolve(false);
        await decision.promise;
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(mockNotifyUser).not.toHaveBeenCalled();
    });

    it('flatten-track dispatches the captured original target only after acceptance', async () => {
        const decision = Promise.withResolvers<boolean>();
        mockConfirmUser.mockReturnValue(decision.promise);
        runAction('flatten-track');
        mockGetSelectedTrackId.mockReturnValue('t2');
        decision.resolve(true);
        await vi.waitFor(() => expect(executeUserAppAction).toHaveBeenCalledTimes(1));
        expect(executeUserAppAction).toHaveBeenCalledWith(
            { type: 'flattenTrack', payload: { trackId: 't1' } },
            { shouldExecute: expect.any(Function) }
        );
    });

    it('flatten-track contains dispatcher rejection and reports the failure visibly', async () => {
        mockConfirmUser.mockResolvedValue(true);
        executeUserAppAction.mockRejectedValue(new Error('Flatten commit refused'));
        runAction('flatten-track');
        await vi.waitFor(() =>
            expect(mockNotifyUser).toHaveBeenCalledExactlyOnceWith(
                'Flatten could not finish. Check the track before trying again.',
                'error'
            )
        );
    });

    it('flatten-track reports committed follow-up failure without suggesting a retry', async () => {
        const { createAppActionCommittedError } = await import('#/modules/Command/useCases');
        mockConfirmUser.mockResolvedValue(true);
        executeUserAppAction.mockRejectedValue(
            createAppActionCommittedError({ actionType: 'flattenTrack', cause: new Error('history receipt') })
        );

        runAction('flatten-track');

        await vi.waitFor(() =>
            expect(mockNotifyUser).toHaveBeenCalledExactlyOnceWith(
                'Flatten changed the project, but follow-up processing failed. Check the project before continuing.',
                'error'
            )
        );
        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
    });

    it('flatten-track is still listed with the same metadata and does nothing without selection', () => {
        const command = trackCommands.find((candidate) => candidate.id === 'flatten-track');
        expect(command).toMatchObject({
            label: 'Flatten Track',
            description: 'Commit a frozen track to audio',
            category: 'Track',
        });
        expect(command?.isAvailable).toBeUndefined();
        expect(command?.shortcut).toBeUndefined();
        mockGetSelectedTrackId.mockReturnValue(null);
        runAction('flatten-track');
        expect(mockConfirmUser).not.toHaveBeenCalled();
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('bounce-to-new-track dispatches bounceToNewTrack action', async () => {
        runAction('bounce-to-new-track');
        await flush();
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'bounceToNewTrack',
            payload: { trackId: 't1' },
        });
    });

    it('bounce-in-place dispatches bounceInPlace action', async () => {
        runAction('bounce-in-place');
        await flush();
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'bounceInPlace',
            payload: { trackId: 't1' },
        });
    });

    it('arm-track dispatches armTrack with armed: true', async () => {
        runAction('arm-track');
        await flush();
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'armTrack',
            payload: { trackId: 't1', armed: true },
        });
    });

    it('solo-track dispatches soloTrack with soloed: true', async () => {
        runAction('solo-track');
        await flush();
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'soloTrack',
            payload: { trackId: 't1', soloed: true },
        });
    });

    it('mute-track dispatches muteTrack with muted: true', async () => {
        runAction('mute-track');
        await flush();
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'muteTrack',
            payload: { trackId: 't1', muted: true },
        });
    });

    it('group-tracks dispatches groupTracks wrapping the selected trackId', async () => {
        runAction('group-tracks');
        await flush();
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'groupTracks',
            payload: { trackIds: ['t1'], name: 'Group' },
        });
    });

    it('group-tracks dispatches multiple selected track IDs from marquee and clip selections', async () => {
        const originalTracks = mockTrackStore.value.tracks;
        mockTrackStore.value.tracks = [
            ...originalTracks,
            {
                id: 't2',
                name: 'Track 2',
                kind: 'audio',
                parentId: null,
                clips: [{ id: 'clip-2' }],
                groupId: null,
                frozen: false,
                freezeState: { status: 'unfrozen' },
            } as unknown as (typeof originalTracks)[number],
        ];
        mockClipSelectionStore.value = {
            selectedClipId: 'clip-2',
            selectedClipIds: [],
            marqueeSelection: null,
        };

        runAction('group-tracks');
        await flush();
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'groupTracks',
            payload: { trackIds: ['t1', 't2'], name: 'Group' },
        });

        mockTrackStore.value.tracks = originalTracks;
    });

    it('ungroup-tracks dispatches ungroupTracks when a folder track is selected', async () => {
        const originalTracks = mockTrackStore.value.tracks;
        mockTrackStore.value.tracks = [
            {
                id: 'f1',
                name: 'Drums',
                kind: 'folder',
                parentId: null,
                clips: [],
                groupId: null,
                frozen: false,
                freezeState: { status: 'unfrozen' },
            } as unknown as (typeof originalTracks)[number],
        ];
        mockGetSelectedTrackId.mockReturnValue('f1');

        runAction('ungroup-tracks');
        await flush();
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'ungroupTracks',
            payload: { groupId: 'f1' },
        });

        mockTrackStore.value.tracks = originalTracks;
    });

    it('ungroup-tracks dispatches parent folder id when a child track inside a folder is selected', async () => {
        const originalTracks = mockTrackStore.value.tracks;
        mockTrackStore.value.tracks = [
            {
                id: 'f1',
                name: 'Drums',
                kind: 'folder',
                parentId: null,
                clips: [],
                groupId: null,
                frozen: false,
                freezeState: { status: 'unfrozen' },
            } as unknown as (typeof originalTracks)[number],
            {
                ...originalTracks[0]!,
                parentId: 'f1',
                groupId: null,
            },
        ];
        mockGetSelectedTrackId.mockReturnValue('t1');

        runAction('ungroup-tracks');
        await flush();
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'ungroupTracks',
            payload: { groupId: 'f1' },
        });

        mockTrackStore.value.tracks = originalTracks;
    });

    it('ungroup-tracks falls back to getSelectedTrackIds when selectedTrackId is null', async () => {
        const originalTracks = mockTrackStore.value.tracks;
        mockTrackStore.value.tracks = [
            {
                id: 'f1',
                name: 'Drums',
                kind: 'folder',
                parentId: null,
                clips: [],
                groupId: null,
                frozen: false,
                freezeState: { status: 'unfrozen' },
            } as unknown as (typeof originalTracks)[number],
            {
                ...originalTracks[0]!,
                parentId: 'f1',
                clips: [{ id: 'clip-1' }],
                groupId: null,
            } as unknown as (typeof originalTracks)[number],
        ];
        mockGetSelectedTrackId.mockReturnValue(null);
        mockTrackStore.value.selectedTrackId = null;
        mockClipSelectionStore.value = { selectedClipId: 'clip-1', selectedClipIds: [], marqueeSelection: null };

        runAction('ungroup-tracks');
        await flush();
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'ungroupTracks',
            payload: { groupId: 'f1' },
        });

        mockTrackStore.value.tracks = originalTracks;
    });

    it('ungroup-tracks dispatches ungroupTracks with the track groupId from the store', async () => {
        runAction('ungroup-tracks');
        await flush();
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'ungroupTracks',
            payload: { groupId: 'grp-1' },
        });
    });

    it('ungroup-tracks does nothing when the track has no groupId', async () => {
        const track = mockTrackStore.value.tracks[0] as Record<string, unknown>;
        const original = track.groupId;
        track.groupId = undefined;
        runAction('ungroup-tracks');
        await flush();
        expect(executeUserAppAction).not.toHaveBeenCalled();
        // Restore for other tests
        track.groupId = original;
    });

    it('guarded commands do nothing when no track is selected', async () => {
        mockTrackStore.value.selectedTrackId = null;
        mockGetSelectedTrackId.mockReturnValue(null);
        runAction('freeze-track');
        runAction('arm-track');
        runAction('group-tracks');
        runAction('ungroup-tracks');
        await flush();
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });
});

describe('trackCommands — declarative actions', () => {
    it('add-audio-track is a static action object with kind audio', () => {
        const cmd = trackCommands.find((c) => c.id === 'add-audio-track')!;
        // Nameless: the track owner numbers it per kind on each run.
        expect(cmd.action).toEqual({ type: 'addTrack', payload: { kind: 'audio' } });
    });

    it('add-midi-track is a static action object with kind midi', () => {
        const cmd = trackCommands.find((c) => c.id === 'add-midi-track')!;
        expect(cmd.action).toEqual({ type: 'addTrack', payload: { kind: 'midi' } });
    });

    it('add-folder is a static action object', () => {
        const cmd = trackCommands.find((c) => c.id === 'add-folder')!;
        expect(cmd.action).toEqual({ type: 'createFolder', payload: { name: 'Folder' } });
    });

    it('clear-solos is a static action object', () => {
        const cmd = trackCommands.find((c) => c.id === 'clear-solos')!;
        expect(cmd.action).toEqual({ type: 'clearSolos' });
    });

    it('consolidate-all-tracks is a static action object', () => {
        const cmd = trackCommands.find((c) => c.id === 'consolidate-all-tracks')!;
        expect(cmd.action).toEqual({ type: 'consolidateAllTracks' });
    });
});
