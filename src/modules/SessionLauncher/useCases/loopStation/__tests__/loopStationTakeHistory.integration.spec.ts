import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, readUndoHistoryAudioBufferIds } from '#/modules/Arrangement/useCases';
import { openCachedAudioBufferHold } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeUserAppAction,
    redo,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    revertAction,
    setActionHistoryMetadataPort,
    syncActionReplayMetadata,
    undo,
} from '#/modules/Command/useCases';
import { actionHistoryStore } from '#/modules/CrdtDocument/stores';
import {
    captureProjectRootIdentity,
    clearActionHistory,
    createCrdtDoc,
    DOC_PREFIX_ROOT,
    getCrdtDoc,
    markActionHistoryEntryReverted,
    recordActionHistoryEntries,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    subscribeToPublishedActionHistory,
} from '#/modules/CrdtDocument/useCases';
import { readCommittedLoopStation, type CommittedLoopSlot } from '#/utils/loopStationProjectData';

import { committedLoopStationStore } from '../../../stores/committedLoopStationStore';
import { loopStationStore } from '../../../stores/loopStationStore';
import { getSessionLauncherHandlers } from '../../getSessionLauncherHandlers';
import { clearSlot } from '../clearSlot';
import { describeCommittedLoopSlot } from '../describeCommittedLoopSlot';
import { loopSlotAudio } from '../loopSlotAudio';
import { projectCommittedLoopSlots } from '../projectCommittedLoopSlots';
import { publishCommittedLoopTake } from '../publishCommittedLoopTake';
import { resetLoopStationForProject } from '../resetLoopStationForProject';
import { setFixedLoopLength } from '../setFixedLoopLength';
import { toggleArm } from '../toggleArm';
import { toggleSync } from '../toggleSync';
import { updateLoopSlot } from '../updateLoopSlot';

const notifications = vi.hoisted(() => ({ notifyUser: vi.fn() }));
const audio = vi.hoisted(() => ({ buffers: new Map<string, AudioBuffer>() }));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: notifications.notifyUser }));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getCachedAudioBuffer: ({ bufferId }: { bufferId: string }) => audio.buffers.get(bufferId) ?? null,
}));

const PAD = { id: 'slot-a', trackId: 'track-a', row: 0, column: 0 };

function layerOf(id: string, layerIndex: number): CommittedLoopSlot['layers'][number] {
    const layer = { id, layerIndex, recordedAt: '2026-12-10T12:00:00.000Z', muted: false, volume: 1 };
    if (layerIndex === 0) {
        return layer;
    }
    return { ...layer, mixedOverdub: true };
}

/** The committed loop after these takes: the first pass, then each overdub mix. */
function loopOf(...bufferIds: string[]): CommittedLoopSlot {
    return {
        ...PAD,
        lengthBeats: 4,
        audioBufferId: bufferIds.at(-1) ?? '',
        layers: bufferIds.map(layerOf),
        volume: 1,
        quantize: true,
        fadeBeats: 0,
    };
}

const committed = () => committedLoopStationStore.value?.slots;
const pad = () => loopStationStore.value?.slots.find((slot) => slot.id === PAD.id);

/** What a save would write. */
function savedLoops(): readonly CommittedLoopSlot[] {
    flushAutomergeStorageWrites();
    return readCommittedLoopStation(getCrdtDoc(DOC_PREFIX_ROOT)?.loopStation).slots;
}

/** Publishes a finished take the way a first pass and an overdub both do. */
async function publishTake(slot: CommittedLoopSlot): Promise<void> {
    const publication: Parameters<typeof publishCommittedLoopTake>[0] = {
        slot,
        isCurrent: () => true,
        install: () => updateLoopSlot(slot.id, (current) => ({ ...current, ...slot, state: 'stopped' })),
    };
    const previous = committed()?.find(({ id }) => id === slot.id);
    if (previous) {
        publication.previousBufferId = previous.audioBufferId;
    }
    await publishCommittedLoopTake(publication);
}

function finishTake(...bufferIds: string[]): Promise<void> {
    return publishTake(loopOf(...bufferIds));
}

/** The handlers and replay contracts a boot registers. */
function registerProduction(): void {
    clearHandlerRegistry();
    registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
}

/** Runtime pads and live history go; the saved loops and the session history come back. */
function reloadPage(): void {
    undoHistoryStore.set({ past: [], future: [] });
    registerProduction();
    resetLoopStationForProject();
    projectCommittedLoopSlots();
}

function pressSlotKey(direction: 'undo' | 'redo'): Promise<void> {
    return executeUserAppAction(
        { type: 'toggleLoopRecord', payload: { slotId: PAD.id, direction } },
        { skipMacroRecording: true }
    );
}

function pressUndoKey(): Promise<void> {
    return pressSlotKey('undo');
}

/** The runtime an overdub leaves behind, which lets the slot's own keys swap the two mixes. */
function holdOverdubRuntime(): void {
    audio.buffers.set('take-1', audioBuffer());
    audio.buffers.set('mix', audioBuffer());
    loopSlotAudio.set(PAD.id, {
        kind: 'loop',
        bufferId: 'mix',
        cacheHold: openCachedAudioBufferHold(),
        playing: null,
        history: {
            bufferId: 'take-1',
            cacheHold: openCachedAudioBufferHold(),
            layers: loopOf('take-1').layers,
            direction: 'undo',
            root: captureProjectRootIdentity(),
        },
    });
    updateLoopSlot(PAD.id, (current) => ({ ...current, overdubHistory: 'undo' }));
}

const REDO_HOLDS_TAKE =
    'Redo still holds a recording. Use the app’s Redo to bring it back, or the app’s Undo to go further back.';

function audioBuffer(): AudioBuffer {
    const data = new Float32Array(4);
    return {
        length: 4,
        sampleRate: 48_000,
        duration: 4 / 48_000,
        numberOfChannels: 1,
        getChannelData: () => data,
        copyFromChannel: (destination, _channelNumber, startInChannel = 0) => {
            destination.set(data.subarray(startInChannel, startInChannel + destination.length));
        },
        copyToChannel: (source, _channelNumber, startInChannel = 0) => {
            data.set(source, startInChannel);
        },
    };
}

describe('Loop Station takes in app history', () => {
    beforeEach(async () => {
        vi.clearAllMocks();
        audio.buffers.clear();
        fillCommandRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('loop station take history');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getSessionLauncherHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();

        const track = createTrack({ id: PAD.trackId, name: 'Drums', kind: 'audio', withoutDefaultDevice: true });
        trackStore.set({ ...defaultTrackState, tracks: [track] });
        resetLoopStationForProject();
        committedLoopStationStore.set({ slots: [] });
        loopStationStore.set({
            slots: [],
            sceneCount: 8,
            activeScene: 0,
            armed: false,
            syncToTransport: true,
            fixedLoopLengthBars: 0,
        });
        flushAutomergeStorageWrites();
        await executeUserAppAction({ type: 'editLoopStationSlot', payload: { kind: 'create', pad: PAD } });
    });

    afterEach(() => {
        resetLoopStationForProject();
        committedLoopStationStore.set({ slots: [] });
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set(defaultTrackState);
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('brings back a first take that the Undo key cleared, one step per press', async () => {
        await finishTake('take-1');
        await pressUndoKey();
        expect(committed()).toEqual([]);

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(committed()).toEqual([loopOf('take-1')]);
        expect(pad()).toMatchObject({ state: 'stopped', audioBufferId: 'take-1', lengthBeats: 4 });

        await undo();
        expect(committed()).toEqual([]);
        await redo();
        expect(committed()).toEqual([loopOf('take-1')]);
        await redo();
        expect(committed()).toEqual([]);
    });

    it('keeps both takes through the Undo key, a second recording and two app Undos', async () => {
        await finishTake('take-1');
        await pressUndoKey();
        await finishTake('take-2');

        await undo();
        expect(committed()).toEqual([]);
        await undo();
        expect(committed()).toEqual([loopOf('take-1')]);
        await redo();
        await redo();
        expect(committed()).toEqual([loopOf('take-2')]);
    });

    it('takes a new slot’s recording away and gives it back, keeping the slot', async () => {
        await finishTake('take-1');

        await undo();
        expect(committed()).toEqual([]);
        expect(pad()).toMatchObject({ ...PAD, state: 'empty' });
        await redo();
        expect(committed()).toEqual([loopOf('take-1')]);
        expect(pad()).toMatchObject({ state: 'stopped', audioBufferId: 'take-1' });
    });

    it.each([
        ['Arm keys', () => toggleArm()],
        ['Sync', () => toggleSync()],
        ['fixed length', () => setFixedLoopLength(4)],
    ])('keeps an undone take in Redo after changing %s', async (_control, changeControl) => {
        await finishTake('take-1');
        await undo();
        const history = undoHistoryStore.value;
        expect(history?.future).toHaveLength(1);
        expect(committed()).toEqual([]);
        expect(pad()).toMatchObject({ state: 'empty' });

        changeControl();

        expect(undoHistoryStore.value).toEqual(history);
        await redo();
        expect(committed()).toEqual([loopOf('take-1')]);
        expect(savedLoops()).toEqual([loopOf('take-1')]);
        expect(pad()).toMatchObject({ state: 'stopped', audioBufferId: 'take-1' });
    });

    it('takes back only the newer recording after Clear loop, then the cleared one', async () => {
        await finishTake('take-1');
        await clearSlot(PAD.id);
        await finishTake('take-2');

        await undo();
        expect(committed()).toEqual([]);
        expect(pad()).toMatchObject({ state: 'empty' });
        await undo();
        expect(committed()).toEqual([loopOf('take-1')]);
    });

    it('removes only the overdub, then the first take, and redoes both', async () => {
        await finishTake('take-1');
        await finishTake('take-1', 'mix');
        expect(readUndoHistoryAudioBufferIds().has('take-1')).toBe(true);
        expect(readUndoHistoryAudioBufferIds().has('mix')).toBe(true);

        await undo();
        expect(committed()).toEqual([loopOf('take-1')]);
        expect(savedLoops()).toEqual([loopOf('take-1')]);
        await undo();
        expect(committed()).toEqual([]);
        expect(savedLoops()).toEqual([]);
        await redo();
        expect(committed()).toEqual([loopOf('take-1')]);
        await redo();
        expect(committed()).toEqual([loopOf('take-1', 'mix')]);
        expect(savedLoops()).toEqual([loopOf('take-1', 'mix')]);
    });

    it('drops Redo and lets go of its audio when a new overdub follows an Undo', async () => {
        await finishTake('take-1');
        await finishTake('take-1', 'mix');
        await undo();

        await finishTake('take-1', 'mix-again');

        expect(readUndoHistoryAudioBufferIds().has('mix')).toBe(false);
        expect(readUndoHistoryAudioBufferIds().has('mix-again')).toBe(true);
        await redo();
        expect(committed()).toEqual([loopOf('take-1', 'mix-again')]);
        await undo();
        expect(committed()).toEqual([loopOf('take-1')]);
        await undo();
        expect(committed()).toEqual([]);
    });

    it('agrees with the slot’s Undo key on an overdub', async () => {
        await finishTake('take-1');
        await finishTake('take-1', 'mix');
        holdOverdubRuntime();

        await pressUndoKey();
        expect(committed()).toEqual([loopOf('take-1')]);

        await undo();
        expect(committed()).toEqual([loopOf('take-1', 'mix')]);
        await undo();
        expect(committed()).toEqual([loopOf('take-1')]);
        await undo();
        expect(committed()).toEqual([]);
    });

    it('refuses the slot’s Undo key while Redo holds an overdub of that slot', async () => {
        await finishTake('take-1');
        await finishTake('take-1', 'mix');
        await undo();

        await pressUndoKey();

        expect(committed()).toEqual([loopOf('take-1')]);
        expect(notifications.notifyUser).toHaveBeenCalledWith(REDO_HOLDS_TAKE, 'warning');
        await redo();
        expect(committed()).toEqual([loopOf('take-1', 'mix')]);
    });

    it('refuses the slot’s Undo key while Redo holds another slot’s take', async () => {
        const other = { ...PAD, id: 'slot-b', row: 1 };
        const otherTake = { ...loopOf('take-b'), ...other };
        await executeUserAppAction({ type: 'editLoopStationSlot', payload: { kind: 'create', pad: other } });
        await finishTake('take-1');
        await publishTake(otherTake);
        await undo();

        await pressUndoKey();

        expect(committed()).toEqual([loopOf('take-1')]);
        await redo();
        expect(committed()).toEqual([loopOf('take-1'), otherTake]);
    });

    it('refuses the slot’s Redo key while Redo holds a take', async () => {
        const other = { ...PAD, id: 'slot-b', row: 1 };
        const otherTake = { ...loopOf('take-b'), ...other };
        await executeUserAppAction({ type: 'editLoopStationSlot', payload: { kind: 'create', pad: other } });
        await finishTake('take-1');
        await finishTake('take-1', 'mix');
        holdOverdubRuntime();
        await pressUndoKey();
        await publishTake(otherTake);
        await undo();

        await pressSlotKey('redo');

        expect(committed()).toEqual([loopOf('take-1')]);
        await redo();
        expect(committed()).toEqual([loopOf('take-1'), otherTake]);
    });

    it('keeps the slot’s Undo key working while Redo holds only a step without a take', async () => {
        await finishTake('take-1');
        const other = { ...PAD, id: 'slot-b', row: 1 };
        await executeUserAppAction({ type: 'editLoopStationSlot', payload: { kind: 'create', pad: other } });
        await undo();

        await pressUndoKey();

        expect(committed()).toEqual([]);
        expect(notifications.notifyUser).not.toHaveBeenCalled();
    });

    it('leaves a first pass that is still recording alone on app Undo and Redo', async () => {
        await finishTake('take-1');
        await undo();
        const dispose = vi.fn();
        loopSlotAudio.set(PAD.id, { kind: 'capture', dispose, finish: vi.fn() });
        updateLoopSlot(PAD.id, (current) => ({ ...current, state: 'recording' }));

        await expect(undo()).resolves.toEqual({ headConsumed: false });
        await redo();

        expect(dispose).not.toHaveBeenCalled();
        expect(pad()).toMatchObject({ state: 'recording' });
        expect(committed()).toEqual([]);
        expect(notifications.notifyUser).toHaveBeenCalledWith(
            'Finish or stop the loop recording in progress before using Undo or Redo.',
            'warning'
        );
    });

    it('keeps one slot’s take on app Undo while another slot is recording', async () => {
        const other = { ...PAD, id: 'slot-b', row: 1 };
        await executeUserAppAction({ type: 'editLoopStationSlot', payload: { kind: 'create', pad: other } });
        await finishTake('take-1');
        const dispose = vi.fn();
        loopSlotAudio.set(other.id, { kind: 'capture', dispose, finish: vi.fn() });

        await expect(undo()).resolves.toEqual({ headConsumed: false });

        expect(committed()).toEqual([loopOf('take-1')]);
        expect(dispose).not.toHaveBeenCalled();
    });

    it('keeps the undone take in Redo through Clear on the emptied slot', async () => {
        await finishTake('take-1');
        await undo();

        await clearSlot(PAD.id);
        await redo();

        expect(committed()).toEqual([loopOf('take-1')]);
    });

    it('keeps the undone take in Redo through Clear on a first pass still recording', async () => {
        await finishTake('take-1');
        await undo();
        const dispose = vi.fn();
        loopSlotAudio.set(PAD.id, { kind: 'capture', dispose, finish: vi.fn() });

        await clearSlot(PAD.id);
        await redo();

        expect(dispose).toHaveBeenCalledOnce();
        expect(committed()).toEqual([loopOf('take-1')]);
    });

    it('leaves an overdub that is still recording alone on app Undo and Redo', async () => {
        await finishTake('take-1');
        await finishTake('take-1', 'mix');
        await undo();
        const dispose = vi.fn();
        loopSlotAudio.set(PAD.id, {
            kind: 'loop',
            bufferId: 'take-1',
            cacheHold: openCachedAudioBufferHold(),
            playing: null,
            overdub: { dispose, finish: vi.fn() },
        });

        await expect(undo()).resolves.toEqual({ headConsumed: false });
        await redo();

        expect(dispose).not.toHaveBeenCalled();
        expect(committed()).toEqual([loopOf('take-1')]);
    });

    it('never removes a slot that holds a take when the newer history step is stale', async () => {
        await finishTake('take-1');
        // A collaborator's recording replaces this one without a local history step.
        committedLoopStationStore.set({ slots: [loopOf('theirs')] });
        updateLoopSlot(PAD.id, (current) => ({ ...current, ...loopOf('theirs') }));
        flushAutomergeStorageWrites();

        await expect(undo()).resolves.toEqual({ headConsumed: false });

        expect(committed()).toEqual([loopOf('theirs')]);
        expect(pad()).toMatchObject({ audioBufferId: 'theirs' });
    });

    describe('through the history panel', () => {
        let unsubscribeFromHistory: () => void = () => undefined;

        beforeEach(async () => {
            setActionHistoryMetadataPort({
                record: recordActionHistoryEntry,
                recordBatch: recordActionHistoryEntries,
                markReverted: markActionHistoryEntryReverted,
                clear: clearActionHistory,
            });
            unsubscribeFromHistory = subscribeToPublishedActionHistory({
                onHistory: syncActionReplayMetadata,
                onRootReplaced: resetActionReplayAuthority,
            });
            resetLoopStationForProject();
            clearUndoHistory();
            await executeUserAppAction({ type: 'editLoopStationSlot', payload: { kind: 'create', pad: PAD } });
        });

        afterEach(() => {
            unsubscribeFromHistory();
            clearActionHistory();
        });

        it('keeps Redo through Revert of New slot once Undo has already removed the slot', async () => {
            await finishTake('take-1');
            await undo();
            await undo();
            const created = actionHistoryStore.value?.entries.find((entry) => entry.label === 'Create loop slot');

            await expect(revertAction(created?.id ?? '')).resolves.toEqual({ status: 'executed' });
            await redo();
            await redo();

            expect(committed()).toEqual([loopOf('take-1')]);
            expect(pad()).toMatchObject({ state: 'stopped', audioBufferId: 'take-1' });
        });
    });

    describe('after a page reload', () => {
        beforeEach(async () => {
            // Boot registers the replay contracts before any edit; session history keeps only what they cover.
            registerProduction();
            resetLoopStationForProject();
            clearUndoHistory();
            await executeUserAppAction({ type: 'editLoopStationSlot', payload: { kind: 'create', pad: PAD } });
        });

        afterEach(() => {
            sessionStorage.removeItem('sourdaw-undo-session');
        });

        it('redoes an undone take into the slot the reload dropped, and reaches the history before it', async () => {
            await finishTake('take-1');
            await undo();

            reloadPage();
            expect(pad()).toBeUndefined();

            await redo();
            expect(committed()).toEqual([loopOf('take-1')]);
            expect(pad()).toMatchObject({ state: 'stopped', audioBufferId: 'take-1' });
            await undo();
            await expect(undo()).resolves.toEqual({ headConsumed: true });
            expect(loopStationStore.value?.slots).toEqual([]);
        });

        it('brings a cleared take back after the reload dropped its slot', async () => {
            await finishTake('take-1');
            await clearSlot(PAD.id);

            reloadPage();
            await undo();

            expect(committed()).toEqual([loopOf('take-1')]);
            expect(pad()).toMatchObject({ state: 'stopped', audioBufferId: 'take-1' });
        });

        it('undoes and redoes New slot when the reload already dropped the empty slot', async () => {
            reloadPage();

            await expect(undo()).resolves.toEqual({ headConsumed: true });
            await redo();

            expect(pad()).toMatchObject({ ...PAD, state: 'empty' });
        });
    });

    describe('recordedBeatsPerBar persistence, history, and overdubs', () => {
        it.each([3, null])(
            'keeps recordedBeatsPerBar (%s) through CRDT save, undo/redo, reload, and overdub',
            async (recordedBeatsPerBar) => {
                await publishTake({ ...loopOf('take-1'), lengthBeats: 12, recordedBeatsPerBar });
                expect(savedLoops()).toEqual([{ ...loopOf('take-1'), lengthBeats: 12, recordedBeatsPerBar }]);
                expect(pad()?.recordedBeatsPerBar).toBe(recordedBeatsPerBar);

                await undo();
                expect(savedLoops()).toEqual([]);
                expect('recordedBeatsPerBar' in pad()!).toBe(false);

                await redo();
                expect(savedLoops()).toEqual([{ ...loopOf('take-1'), lengthBeats: 12, recordedBeatsPerBar }]);
                expect(pad()?.recordedBeatsPerBar).toBe(recordedBeatsPerBar);

                const overdubCommitted = describeCommittedLoopSlot({
                    ...pad()!,
                    audioBufferId: 'mix',
                    layers: loopOf('take-1', 'mix').layers,
                });
                expect(overdubCommitted?.recordedBeatsPerBar).toBe(recordedBeatsPerBar);
                if (!overdubCommitted) {
                    throw new Error('Expected committed overdub slot');
                }
                await publishTake(overdubCommitted);
                expect(savedLoops()).toEqual([overdubCommitted]);

                reloadPage();
                expect(savedLoops()).toEqual([overdubCommitted]);
                expect(pad()?.recordedBeatsPerBar).toBe(recordedBeatsPerBar);

                await clearSlot(PAD.id);
                expect('recordedBeatsPerBar' in pad()!).toBe(false);
                await undo();
                expect(pad()?.recordedBeatsPerBar).toBe(recordedBeatsPerBar);
            }
        );

        it('keeps omitted recordedBeatsPerBar omitted on legacy loops', async () => {
            await finishTake('take-1');

            const [saved] = savedLoops();
            expect(saved).toEqual(loopOf('take-1'));
            expect('recordedBeatsPerBar' in saved!).toBe(false);
            expect('recordedBeatsPerBar' in describeCommittedLoopSlot(pad()!)!).toBe(false);
        });
    });
});
