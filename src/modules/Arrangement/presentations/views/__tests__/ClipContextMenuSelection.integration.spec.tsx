import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Clip } from '../../../models/Track';
import { clipSelectionStore, defaultClipSelectionState } from '../../../stores/clipSelectionStore';
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { ClipContextMenu } from '../ClipContextMenu';

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

type Placement = { id: string; trackId: string; startBeat: number; endBeat: number; locked: boolean };

const KEYS = 'track-keys';
const FROZEN = 'track-frozen';

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function midiClip(id: string, trackId: string, startBeat: number, endBeat: number, locked = false): Clip {
    return ClipDummy.create({
        id,
        trackId,
        name: `Clip ${id}`,
        type: 'midi',
        audioBufferId: undefined,
        startBeat,
        endBeat,
        locked,
    });
}

/** Three clips with a one-beat gap between each, so a copy placed right after its own clip lands on the next. */
function seedProject(options: { lockMiddle?: boolean; frozenClip?: boolean } = {}): void {
    const tracks = [
        TrackDummy.create({
            id: KEYS,
            name: 'Keys',
            kind: 'midi',
            clips: [
                midiClip('a', KEYS, 0, 4),
                midiClip('b', KEYS, 5, 9, options.lockMiddle),
                midiClip('c', KEYS, 10, 14),
            ],
        }),
    ];
    if (options.frozenClip) {
        tracks.push(
            TrackDummy.create({
                id: FROZEN,
                name: 'Frozen',
                kind: 'midi',
                frozen: true,
                clips: [midiClip('f', FROZEN, 0, 4)],
            })
        );
    }
    trackStore.set({ tracks, selectedTrackId: KEYS, ghostClips: [] });
    flushAutomergeStorageWrites();
}

function placements(): Placement[] {
    return (trackStore.value?.tracks ?? [])
        .flatMap((track) =>
            track.clips.map((clip) => ({
                id: clip.id,
                trackId: track.id,
                startBeat: clip.startBeat,
                endBeat: clip.endBeat,
                locked: clip.locked,
            }))
        )
        .sort((left, right) => left.trackId.localeCompare(right.trackId) || left.startBeat - right.startBeat);
}

function spans(): string[] {
    return placements().map((clip) => `${clip.trackId}:${clip.startBeat}-${clip.endBeat}`);
}

function select(clipIds: string[]): void {
    clipSelectionStore.set({
        ...defaultClipSelectionState,
        selectedClipId: clipIds[0] ?? null,
        selectedClipIds: clipIds,
    });
}

function chooseFromMenu(clipId: string, item: RegExp): void {
    const menu = render(<ClipContextMenu x={0} y={0} clipId={clipId} splitBeat={0} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('menuitem', { name: item }));
    // A chosen item closes the menu, as onClose does in the timeline.
    menu.unmount();
}

describe('clip menu Delete and Duplicate on a selection (#8033)', () => {
    let notifications: NotifyPayload[] = [];
    let unsubscribe: () => void = () => undefined;

    beforeEach(() => {
        Container.clear();
        fillCommandRegisteredPorts();
        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribe = notificationEventBus.on('ui.notify', (notification) => {
            notifications.push(notification);
        });
        setNotificationEventBus(notificationEventBus);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('clip menu selection integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        agentProjectRepairStateStore.set(null);
        clipSelectionStore.set(defaultClipSelectionState);
    });

    afterEach(() => {
        agentProjectRepairStateStore.set(null);
        clipSelectionStore.set(defaultClipSelectionState);
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        flushAutomergeStorageWrites();
        unsubscribe();
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('deletes every selected clip, one undo restores them all and one redo removes them again', async () => {
        seedProject();
        const before = placements();
        select(['a', 'b', 'c']);

        chooseFromMenu('b', /^Delete \(3\)/);

        await vi.waitFor(() => expect(placements()).toEqual([]));
        expect(notifications).toEqual([]);

        await undo();
        expect(placements()).toEqual(before);

        await redo();
        expect(placements()).toEqual([]);
        expect(notifications).toEqual([]);
    });

    it('duplicates the selection forward by its span, as Cmd+D does, selecting the copies', async () => {
        seedProject();
        select(['a', 'b', 'c']);

        chooseFromMenu('b', /^Duplicate \(3\)/);

        // The selection spans beats 0-14, so every copy moves 14 beats and none lands on an original.
        const duplicated = [
            `${KEYS}:0-4`,
            `${KEYS}:5-9`,
            `${KEYS}:10-14`,
            `${KEYS}:14-18`,
            `${KEYS}:19-23`,
            `${KEYS}:24-28`,
        ];
        await vi.waitFor(() => expect(spans()).toEqual(duplicated));
        const copyIds = placements()
            .filter((clip) => clip.startBeat >= 14)
            .map((clip) => clip.id);
        expect(new Set(clipSelectionStore.value?.selectedClipIds)).toEqual(new Set(copyIds));
        expect(notifications).toEqual([]);

        await undo();
        expect(spans()).toEqual([`${KEYS}:0-4`, `${KEYS}:5-9`, `${KEYS}:10-14`]);

        await redo();
        expect(spans()).toEqual(duplicated);
    });

    it('keeps single-clip Duplicate placing its copy right after the clip', async () => {
        seedProject();

        chooseFromMenu('a', /^Duplicate ⌘D$/);

        await vi.waitFor(() => expect(spans()).toEqual([`${KEYS}:0-4`, `${KEYS}:4-8`, `${KEYS}:5-9`, `${KEYS}:10-14`]));
    });

    it('refuses a selection delete containing a locked clip and a clip on a frozen track, naming both and removing nothing', async () => {
        seedProject({ lockMiddle: true, frozenClip: true });
        const before = placements();
        select(['a', 'b', 'c', 'f']);

        chooseFromMenu('a', /^Delete \(4\)/);

        await vi.waitFor(() => expect(notifications).toHaveLength(1));
        expect(notifications[0]?.level).toBe('warning');
        expect(notifications[0]?.message).toContain('Delete 4 clips was refused:');
        expect(notifications[0]?.message).toContain('Clip "Clip b" on track "Keys"');
        expect(notifications[0]?.message).toContain('is locked');
        expect(notifications[0]?.message).toContain('Track "Frozen" is frozen');
        expect(notifications[0]?.message).toContain('Clip "Clip f" on track "Frozen"');
        expect(placements()).toEqual(before);
        expect(undoHistoryStore.value?.past).toEqual([]);
    });

    it('duplicates a selection containing a locked clip and carries the lock to the copy', async () => {
        seedProject({ lockMiddle: true });
        select(['a', 'b', 'c']);

        chooseFromMenu('b', /^Duplicate \(3\)/);

        await vi.waitFor(() => expect(placements()).toHaveLength(6));
        expect(placements().filter((clip) => clip.locked)).toEqual([
            expect.objectContaining({ id: 'b', startBeat: 5 }),
            expect.objectContaining({ trackId: KEYS, startBeat: 19, endBeat: 23 }),
        ]);
        expect(notifications).toEqual([]);
    });

    it('refuses a selection duplicate that would place a copy on a frozen track, adding nothing', async () => {
        seedProject({ frozenClip: true });
        const before = placements();
        select(['a', 'c', 'f']);

        chooseFromMenu('a', /^Duplicate \(3\)/);

        await vi.waitFor(() => expect(notifications).toHaveLength(1));
        expect(notifications[0]?.level).toBe('warning');
        expect(notifications[0]?.message).toContain('Duplicate clips forward was refused:');
        expect(notifications[0]?.message).toContain('Track "Frozen" is frozen');
        expect(placements()).toEqual(before);
        expect(undoHistoryStore.value?.past).toEqual([]);
    });

    it('refuses single-clip Duplicate of a clip on a frozen track, adding nothing', async () => {
        seedProject({ frozenClip: true });
        const before = placements();

        chooseFromMenu('f', /^Duplicate ⌘D$/);

        await vi.waitFor(() => expect(notifications).toHaveLength(1));
        expect(notifications[0]?.message).toContain('Duplicate clip was refused: Track "Frozen" is frozen.');
        expect(placements()).toEqual(before);
        expect(undoHistoryStore.value?.past).toEqual([]);
    });

    it('refuses the whole gesture with its reason, leaving every clip in place', async () => {
        seedProject();
        const before = placements();
        select(['a', 'b', 'c']);
        agentProjectRepairStateStore.set({
            audioGraphValid: true,
            detectedRevision: 'revision-1',
            inspectionAvailable: true,
            projectInvariantsValid: false,
            rawProjectRetained: true,
            repairCandidates: [],
            status: 'repair-required',
        });

        chooseFromMenu('b', /^Delete \(3\)/);

        await vi.waitFor(() =>
            expect(notifications).toEqual([
                {
                    message:
                        'Delete 3 clips was refused: Project repair is required before project actions can execute',
                    level: 'warning',
                },
            ])
        );
        expect(placements()).toEqual(before);
    });
});
