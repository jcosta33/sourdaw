import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { automationStore } from '#/modules/Automation/stores';
import {
    clearHandlerRegistry,
    macroStore,
    registerHandlerMap,
    undoHistoryStore,
    undoStore,
} from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    getMacroHandlers,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { type AppAction } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Clip } from '../../../models/Track';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { nudgeClip } from '../../../useCases/clipEditing/nudgeClip';
import { renameClip } from '../../../useCases/clipEditing/renameClip';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

let notifications: NotifyPayload[] = [];
let unsubscribeFromNotifications: () => void = () => undefined;

const CLIP_ID = 'clip-a';

function seedMidiClip(overrides: Partial<Clip> = {}, omitOffsetKeys = false): void {
    const clip = ClipDummy.create({
        id: CLIP_ID,
        name: 'Intro',
        trackId: 'track-1',
        type: 'midi',
        startBeat: 0,
        endBeat: 8,
        audioOffsetBeats: 0,
        midiOffsetBeats: 0,
        ...overrides,
    });
    if (omitOffsetKeys) {
        delete clip.audioOffsetBeats;
        delete clip.midiOffsetBeats;
    }
    const track = TrackDummy.create({ id: 'track-1', name: 'Keys', kind: 'midi', clips: [clip] });
    trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
    midiStore.set({
        probabilitySeed: 1,
        notesByClipId: {
            [CLIP_ID]: [
                { id: 'note-left', pitch: 60, startBeat: 1, duration: 1, velocity: 80 },
                { id: 'note-right', pitch: 67, startBeat: 6, duration: 1, velocity: 100 },
            ],
        },
        ccByClipId: {},
        pitchBendByClipId: {},
    });
    flushAutomergeStorageWrites();
}

const LOOP_LENGTH_BEATS = 4;

/** A looped MIDI clip (0 to 12, loop of four beats) holding one note at beat 1 and one at beat 3. */
function seedLoopedMidiClip(): void {
    seedMidiClip({ endBeat: 12, loopEnabled: true, loopLength: LOOP_LENGTH_BEATS });
    midiStore.set({
        probabilitySeed: 1,
        notesByClipId: {
            [CLIP_ID]: [
                { id: 'note-one', pitch: 60, startBeat: 1, duration: 1, velocity: 80 },
                { id: 'note-three', pitch: 64, startBeat: 3, duration: 1, velocity: 90 },
            ],
        },
        ccByClipId: {},
        pitchBendByClipId: {},
    });
    flushAutomergeStorageWrites();
}

/** A looped MIDI clip (0 to 12, loop of four beats) holding notes on the triplet grid, at beats 1/3 and 2/3. */
function seedTripletLoopedMidiClip(): void {
    seedMidiClip({ endBeat: 12, loopEnabled: true, loopLength: LOOP_LENGTH_BEATS });
    midiStore.set({
        probabilitySeed: 1,
        notesByClipId: {
            [CLIP_ID]: [
                { id: 'note-third', pitch: 60, startBeat: 1 / 3, duration: 1 / 3, velocity: 80 },
                { id: 'note-two-thirds', pitch: 64, startBeat: 2 / 3, duration: 1 / 3, velocity: 90 },
            ],
        },
        ccByClipId: {},
        pitchBendByClipId: {},
    });
    flushAutomergeStorageWrites();
}

function seedAudioClip(): void {
    const clip = ClipDummy.create({ id: CLIP_ID, name: 'Intro', trackId: 'track-1', startBeat: 0, endBeat: 8 });
    const track = TrackDummy.create({ id: 'track-1', name: 'Vox', clips: [clip] });
    trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
    flushAutomergeStorageWrites();
}

/** Seeds one clip-scoped automation lane on the clip, with points at beats 2 and 6. */
function seedClipLane(): void {
    automationStore.set({
        lanes: [
            {
                id: 'clip-lane',
                trackId: 'track-1',
                clipId: CLIP_ID,
                parameterId: 'gain',
                parameterName: 'Gain',
                points: [
                    { id: 'lane-point-two', beat: 2, value: 0.25, curve: 'linear', tension: 0 },
                    { id: 'lane-point-six', beat: 6, value: 0.75, curve: 'linear', tension: 0 },
                ],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: 0,
                maxValue: 1,
            },
        ],
    });
    flushAutomergeStorageWrites();
}

type ProjectState = { clips: Clip[]; notes: unknown; lanes: unknown };

function captureProject(): ProjectState {
    return structuredClone({
        clips: trackStore.value?.tracks[0]?.clips ?? [],
        notes: midiStore.value?.notesByClipId ?? {},
        lanes: automationStore.value?.lanes ?? [],
    });
}

function clipA(): Clip | undefined {
    return trackStore.value?.tracks[0]?.clips.find((clip) => clip.id === CLIP_ID);
}

async function undoAll(count: number): Promise<void> {
    for (let step = 0; step < count; step += 1) {
        await undo();
    }
}

async function redoAll(count: number): Promise<void> {
    for (let step = 0; step < count; step += 1) {
        await redo();
    }
}

const PLAIN_OPTIONS = { source: 'prompt' } as const;
const ATOMIC_OPTIONS = { source: 'prompt', requireCompensation: true, groupId: 'clip-edit-batch' } as const;

type RoundTripOptions = {
    /** An atomic, grouped batch is undone and redone as one unit whose inverses replay through batch validation. */
    atomic?: boolean;
    /** The part of the state the redo is compared on. */
    redone?: (state: ProjectState) => unknown;
};

type RoundTripObservation = {
    status: string;
    entries: number;
    undoWarnings: unknown[];
    afterUndo: ProjectState;
    redoWarnings: unknown[];
    afterRedo: unknown;
};

type RoundTrip = { observed: RoundTripObservation; expected: RoundTripObservation };

/** Runs a batch, then undoes and redoes every entry it left, returning what was observed beside what must hold. */
async function runBatchRoundTrip(batch: AppAction[], options: RoundTripOptions = {}): Promise<RoundTrip> {
    const redone = options.redone ?? ((state: ProjectState) => state);
    const before = captureProject();
    const result = await executeAppActionBatch(batch, options.atomic ? ATOMIC_OPTIONS : PLAIN_OPTIONS);
    const after = captureProject();
    const entries = undoStore.value?.past.length ?? 0;
    const units = options.atomic ? 1 : batch.length;

    await undoAll(units);
    const undoWarnings = [...notifications];
    const afterUndo = captureProject();

    await redoAll(units);
    const redoWarnings = [...notifications];
    const afterRedo = redone(captureProject());

    return {
        observed: { status: result.status, entries, undoWarnings, afterUndo, redoWarnings, afterRedo },
        expected: {
            status: 'committed',
            entries: batch.length,
            undoWarnings: [],
            afterUndo: before,
            redoWarnings: [],
            afterRedo: redone(after),
        },
    };
}

const split: AppAction = { type: 'splitClip', payload: { clipId: CLIP_ID, beat: 4 } };

/** The clip edits whose undo this change guards, as one batch member against the MIDI clip (0 to 8, split at 4). */
const midiEdits: Array<{ name: string; edit: AppAction }> = [
    { name: 'renameClip', edit: { type: 'renameClip', payload: { clipId: CLIP_ID, name: 'Renamed' } } },
    { name: 'muteClip', edit: { type: 'muteClip', payload: { clipId: CLIP_ID, muted: true } } },
    { name: 'lockClip', edit: { type: 'lockClip', payload: { clipId: CLIP_ID, locked: true } } },
    { name: 'setClipColor', edit: { type: 'setClipColor', payload: { clipId: CLIP_ID, color: '#00ff00' } } },
    {
        name: 'setClipFollowAction',
        edit: { type: 'setClipFollowAction', payload: { clipId: CLIP_ID, followAction: 'stop' } },
    },
    { name: 'nudgeClip', edit: { type: 'nudgeClip', payload: { clipId: CLIP_ID, beats: 1 } } },
    { name: 'trimClipEnd', edit: { type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat: 3 } } },
    { name: 'trimClipEnd past the split', edit: { type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat: 6 } } },
    { name: 'trimClipStart', edit: { type: 'trimClipStart', payload: { clipId: CLIP_ID, newStartBeat: 1 } } },
    {
        name: 'slipClipContent',
        edit: { type: 'slipClipContent', payload: { clipId: CLIP_ID, clipType: 'midi', offset: 1 } },
    },
];

const BATCH_MODES = [
    { mode: 'atomic', atomic: true, options: ATOMIC_OPTIONS, refusedStatus: 'rejected' },
    // Without compensation required, the split's own validation refuses the batch as a conflict.
    { mode: 'plain', atomic: false, options: PLAIN_OPTIONS, refusedStatus: 'conflicted' },
] as const;

function seedMidiClipWithLane(): void {
    seedMidiClip();
    seedClipLane();
}

function seedAudioClipWithLane(): void {
    seedAudioClip();
    seedClipLane();
}

const splitAt = (beat: number): AppAction => ({ type: 'splitClip', payload: { clipId: CLIP_ID, beat } });
const trimStartTo = (newStartBeat: number): AppAction => ({
    type: 'trimClipStart',
    payload: { clipId: CLIP_ID, newStartBeat },
});
const midiSlipTo = (offset: number): AppAction => ({
    type: 'slipClipContent',
    payload: { clipId: CLIP_ID, clipType: 'midi', offset },
});
const nudgeBy = (beats: number): AppAction => ({ type: 'nudgeClip', payload: { clipId: CLIP_ID, beats } });

type LiveCaptureRow = { name: string; seed: () => void; batch: AppAction[] };

/**
 * A split captures the clip's stored MIDI rows and clip-scoped automation lanes as they stand when the batch is
 * admitted. An earlier edit that moves either leaves that capture stale, so the batch is refused outright.
 */
const LIVE_CAPTURE_REFUSED_ROWS: LiveCaptureRow[] = [
    {
        name: 'a looped start trim past one loop length shifts the stored rows before a split',
        seed: seedLoopedMidiClip,
        batch: [trimStartTo(5), splitAt(8)],
    },
    {
        name: 'a nudge of a MIDI clip shifts its clip-scoped lane before a split',
        seed: seedMidiClipWithLane,
        batch: [nudgeBy(1), splitAt(5)],
    },
    {
        // The audio split writes its admitted lane copy, so it would cut the lane where it stood before the nudge.
        name: 'a nudge of an audio clip shifts its clip-scoped lane before a split',
        seed: seedAudioClipWithLane,
        batch: [nudgeBy(1), splitAt(5)],
    },
    {
        name: 'a looped start trim past one loop length on a triplet offset shifts the stored rows before a split',
        seed: seedTripletLoopedMidiClip,
        batch: [trimStartTo(LOOP_LENGTH_BEATS + 2 / 3), splitAt(8)],
    },
];

/**
 * A split followed by an edit of the fragment that keeps the clip's id that moves its stored rows or clip-scoped lanes. The grouped
 * undo of a grouped batch replays the edit's inverse before the split's restore, and the replay prefix carries
 * neither, so the restore could not vouch for the fragment: the edit is refused at admission in every mode.
 */
const SPLIT_THEN_LIVE_CAPTURE_MOVE_ROWS: LiveCaptureRow[] = [
    {
        name: 'a nudge of the left fragment of a split MIDI clip that owns a clip-scoped lane',
        seed: seedMidiClipWithLane,
        batch: [splitAt(4), nudgeBy(1)],
    },
    {
        name: 'a looped start trim past one loop length of the left fragment of a split',
        seed: seedLoopedMidiClip,
        batch: [splitAt(8), trimStartTo(5)],
    },
];

const RIGHT_CLIP_ID = 'clip-b';

/**
 * Edits of the right fragment a split earlier in the same batch mints. The fragment is not live when the batch is
 * admitted, so no plan reads it and the store holds nothing to capture: the batch is refused rather than committed
 * with an edit that records no inverse.
 */
const RIGHT_FRAGMENT_EDITS: Array<{ name: string; edit: AppAction }> = [
    { name: 'nudgeClip', edit: { type: 'nudgeClip', payload: { clipId: RIGHT_CLIP_ID, beats: 1 } } },
    { name: 'trimClipStart', edit: { type: 'trimClipStart', payload: { clipId: RIGHT_CLIP_ID, newStartBeat: 5 } } },
    { name: 'trimClipEnd', edit: { type: 'trimClipEnd', payload: { clipId: RIGHT_CLIP_ID, newEndBeat: 7 } } },
    {
        name: 'slipClipContent',
        edit: { type: 'slipClipContent', payload: { clipId: RIGHT_CLIP_ID, clipType: 'midi', offset: 1 } },
    },
    { name: 'renameClip', edit: { type: 'renameClip', payload: { clipId: RIGHT_CLIP_ID, name: 'Renamed' } } },
    { name: 'setClipColor', edit: { type: 'setClipColor', payload: { clipId: RIGHT_CLIP_ID, color: '#00ff00' } } },
    {
        name: 'setClipFollowAction',
        edit: { type: 'setClipFollowAction', payload: { clipId: RIGHT_CLIP_ID, followAction: 'stop' } },
    },
    { name: 'muteClip', edit: { type: 'muteClip', payload: { clipId: RIGHT_CLIP_ID, muted: true } } },
    { name: 'lockClip', edit: { type: 'lockClip', payload: { clipId: RIGHT_CLIP_ID, locked: true } } },
    {
        name: 'setClipFade',
        edit: { type: 'setClipFade', payload: { clipId: RIGHT_CLIP_ID, fadeInBeats: 1, fadeOutBeats: 1 } },
    },
];

/** Edits that leave the stored rows and clip-scoped lanes where the split's capture finds them. */
const LIVE_CAPTURE_EXACT_ROWS: LiveCaptureRow[] = [
    {
        name: 'a looped start trim within one loop length before a split',
        seed: seedLoopedMidiClip,
        batch: [trimStartTo(2), splitAt(8)],
    },
    {
        name: 'a looped negative slip rotates via loopOriginBeat with no row shift before a split',
        seed: seedLoopedMidiClip,
        batch: [midiSlipTo(-1), splitAt(8)],
    },
    {
        name: 'a looped negative slip rotates the left fragment of a split with no row shift',
        seed: seedLoopedMidiClip,
        batch: [splitAt(8), midiSlipTo(-1)],
    },
    {
        name: 'a looped slip that does not raise the phase before a split',
        seed: seedLoopedMidiClip,
        batch: [midiSlipTo(1), splitAt(8)],
    },
    {
        name: 'a start trim of a MIDI clip that does not loop before a split',
        seed: seedMidiClipWithLane,
        batch: [trimStartTo(1), splitAt(4)],
    },
    {
        name: 'a backward slip of a MIDI clip that does not loop before a split',
        seed: seedMidiClipWithLane,
        batch: [midiSlipTo(-1), splitAt(4)],
    },
    {
        name: 'an end trim of a MIDI clip before a split',
        seed: seedMidiClipWithLane,
        batch: [{ type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat: 6 } }, splitAt(4)],
    },
    {
        name: 'a nudge of a MIDI clip with no clip-scoped lane before a split',
        seed: seedMidiClip,
        batch: [nudgeBy(1), splitAt(5)],
    },
    {
        name: 'a rename, color, mute and lock of a MIDI clip with a clip-scoped lane before a split',
        seed: seedMidiClipWithLane,
        batch: [
            { type: 'renameClip', payload: { clipId: CLIP_ID, name: 'Renamed' } },
            { type: 'setClipColor', payload: { clipId: CLIP_ID, color: '#00ff00' } },
            { type: 'muteClip', payload: { clipId: CLIP_ID, muted: true } },
            { type: 'lockClip', payload: { clipId: CLIP_ID, locked: true } },
            splitAt(4),
        ],
    },
    {
        name: 'a fade of an audio clip with a clip-scoped lane before a split',
        seed: seedAudioClipWithLane,
        batch: [{ type: 'setClipFade', payload: { clipId: CLIP_ID, fadeInBeats: 1, fadeOutBeats: 1 } }, splitAt(4)],
    },
    {
        name: 'a nudge of the left fragment of a split MIDI clip with no clip-scoped lane',
        seed: seedMidiClip,
        batch: [splitAt(4), nudgeBy(1)],
    },
    {
        name: 'a looped start trim within one loop length on a triplet offset before a split',
        seed: seedTripletLoopedMidiClip,
        batch: [trimStartTo(2 / 3), splitAt(8)],
    },
    {
        name: 'a looped slip within one loop length on a triplet offset before a split',
        seed: seedTripletLoopedMidiClip,
        batch: [midiSlipTo(2 / 3), splitAt(8)],
    },
];

type ClipKind = 'MIDI' | 'audio' | 'looped MIDI' | 'MIDI owning a clip-scoped lane';

/**
 * Each clip kind with the edit payloads the table applies to it. The looped clip's start trim (past one loop
 * length) and slip (whose wrap raises the phase) move its stored rows; the lane clip's nudge moves its lane.
 */
type ClipKindFixture = { seed: () => void; splitBeat: number; endBeat: number; startBeat: number; slip: AppAction };

const CLIP_KINDS: Record<ClipKind, ClipKindFixture> = {
    MIDI: { seed: seedMidiClip, splitBeat: 4, endBeat: 6, startBeat: 1, slip: midiSlipTo(-1) },
    audio: {
        seed: seedAudioClip,
        splitBeat: 4,
        endBeat: 6,
        startBeat: 1,
        slip: { type: 'slipClipContent', payload: { clipId: CLIP_ID, clipType: 'audio', offset: 1 } },
    },
    'looped MIDI': { seed: seedLoopedMidiClip, splitBeat: 8, endBeat: 10, startBeat: 5, slip: midiSlipTo(-1) },
    'MIDI owning a clip-scoped lane': {
        seed: seedMidiClipWithLane,
        splitBeat: 4,
        endBeat: 6,
        startBeat: 1,
        slip: midiSlipTo(-1),
    },
};

const EDIT_NAMES = [
    'renameClip',
    'muteClip',
    'lockClip',
    'setClipColor',
    'setClipFollowAction',
    'setClipFade',
    'nudgeClip',
    'trimClipStart',
    'trimClipEnd',
    'slipClipContent',
] as const;
type EditName = (typeof EDIT_NAMES)[number];

function editOf(name: EditName, kind: ClipKind): AppAction {
    const { endBeat, startBeat } = CLIP_KINDS[kind];
    const edits: Record<EditName, AppAction> = {
        renameClip: { type: 'renameClip', payload: { clipId: CLIP_ID, name: 'Renamed' } },
        muteClip: { type: 'muteClip', payload: { clipId: CLIP_ID, muted: true } },
        lockClip: { type: 'lockClip', payload: { clipId: CLIP_ID, locked: true } },
        setClipColor: { type: 'setClipColor', payload: { clipId: CLIP_ID, color: '#00ff00' } },
        setClipFollowAction: { type: 'setClipFollowAction', payload: { clipId: CLIP_ID, followAction: 'stop' } },
        setClipFade: { type: 'setClipFade', payload: { clipId: CLIP_ID, fadeInBeats: 1, fadeOutBeats: 1 } },
        nudgeClip: nudgeBy(1),
        trimClipStart: trimStartTo(startBeat),
        trimClipEnd: { type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat: endBeat } },
        slipClipContent: CLIP_KINDS[kind].slip,
    };
    return edits[name];
}

const addNote: AppAction = {
    type: 'addNotes',
    payload: { clipId: CLIP_ID, notes: [{ id: 'note-added', pitch: 72, startBeat: 2, duration: 1, velocity: 90 }] },
};

type BatchShape = {
    name: string;
    kinds: readonly ClipKind[];
    batch: (edit: AppAction, kind: ClipKind) => AppAction[];
};

const ALL_KINDS: readonly ClipKind[] = ['MIDI', 'audio', 'looped MIDI', 'MIDI owning a clip-scoped lane'];
const MIDI_KINDS: readonly ClipKind[] = ['MIDI', 'looped MIDI', 'MIDI owning a clip-scoped lane'];

/** Where the edit sits in its batch and what the batch's other action does to the same clip. */
const BATCH_SHAPES: BatchShape[] = [
    { name: 'alone', kinds: ALL_KINDS, batch: (edit) => [edit] },
    {
        name: 'after a split of it',
        kinds: ALL_KINDS,
        batch: (edit, kind) => [splitAt(CLIP_KINDS[kind].splitBeat), edit],
    },
    {
        name: 'after a duplicate of it',
        kinds: ALL_KINDS,
        batch: (edit) => [{ type: 'duplicateClip', payload: { clipId: CLIP_ID } }, edit],
    },
    { name: 'after a nudge of it', kinds: ALL_KINDS, batch: (edit) => [nudgeBy(2), edit] },
    // On an audio clip a start trim is a source edit whose capture the plan does not carry.
    { name: 'after a start trim of it', kinds: ALL_KINDS, batch: (edit) => [trimStartTo(2), edit] },
    { name: 'after a note added to it', kinds: MIDI_KINDS, batch: (edit) => [addNote, edit] },
    {
        name: 'before a split of it',
        kinds: ALL_KINDS,
        batch: (edit, kind) => [edit, splitAt(CLIP_KINDS[kind].splitBeat)],
    },
    {
        name: 'before a duplicate of it',
        kinds: ALL_KINDS,
        batch: (edit) => [edit, { type: 'duplicateClip', payload: { clipId: CLIP_ID } }],
    },
];

const EVERY_EDIT: readonly EditName[] = EDIT_NAMES;
/** A MIDI clip holds no fades, so its fade edit is refused wherever it stands. */
const MIDI_FADE: readonly EditName[] = ['setClipFade'];
/**
 * The audio start trim and audio slip restore a captured clip the plan does not carry, through a restore that must
 * replay alone, so neither is admitted into a batch of more than one action.
 */
const AUDIO_CAPTURED_EDITS: readonly EditName[] = ['trimClipStart', 'slipClipContent'];
const EVERY_KIND_REFUSES_EVERY_EDIT: Record<ClipKind, readonly EditName[]> = {
    MIDI: EVERY_EDIT,
    audio: EVERY_EDIT,
    'looped MIDI': EVERY_EDIT,
    'MIDI owning a clip-scoped lane': EVERY_EDIT,
};
/** Beside a split: the edits that move the stored rows of the looped clip or the lane of the lane clip. */
const BESIDE_A_SPLIT: Record<ClipKind, readonly EditName[]> = {
    MIDI: MIDI_FADE,
    audio: AUDIO_CAPTURED_EDITS,
    'looped MIDI': [...MIDI_FADE, 'trimClipStart'],
    'MIDI owning a clip-scoped lane': [...MIDI_FADE, 'nudgeClip'],
};
/** Beside an edit the plan projects: only what the clip kind itself refuses. */
const BESIDE_A_PROJECTED_EDIT: Record<ClipKind, readonly EditName[]> = {
    MIDI: MIDI_FADE,
    audio: AUDIO_CAPTURED_EDITS,
    'looped MIDI': MIDI_FADE,
    'MIDI owning a clip-scoped lane': MIDI_FADE,
};

/**
 * The admission contract: the edits refused at admission for each batch shape and clip kind, with nothing
 * written and no undo entry. Every other edit is admitted, and undo then redo restore each end state exactly
 * with no warning.
 */
const REFUSED: Record<string, Record<ClipKind, readonly EditName[]>> = {
    alone: { MIDI: MIDI_FADE, audio: [], 'looped MIDI': MIDI_FADE, 'MIDI owning a clip-scoped lane': MIDI_FADE },
    'after a split of it': BESIDE_A_SPLIT,
    'after a duplicate of it': EVERY_KIND_REFUSES_EVERY_EDIT,
    'after a nudge of it': BESIDE_A_PROJECTED_EDIT,
    // An audio start trim is a captured source edit, so no edit of the clip plans after it.
    'after a start trim of it': { ...BESIDE_A_PROJECTED_EDIT, audio: EVERY_EDIT },
    'after a note added to it': EVERY_KIND_REFUSES_EVERY_EDIT,
    'before a split of it': BESIDE_A_SPLIT,
    'before a duplicate of it': EVERY_KIND_REFUSES_EVERY_EDIT,
};

type AdmissionRow = { shape: string; kind: ClipKind; edit: EditName; batch: AppAction[]; seed: () => void };

function admissionRows(admitted: boolean): AdmissionRow[] {
    return BATCH_SHAPES.flatMap((shape) =>
        shape.kinds.flatMap((kind) =>
            EDIT_NAMES.filter((edit) => REFUSED[shape.name]?.[kind].includes(edit) !== admitted).map((edit) => ({
                shape: shape.name,
                kind,
                edit,
                batch: shape.batch(editOf(edit, kind), kind),
                seed: CLIP_KINDS[kind].seed,
            }))
        )
    );
}

/**
 * Plain batches the plan cannot vouch for, which must be refused: an audio start trim or slip beside another
 * source edit of the clip (F1), and an edit after a split and an edit that moves the clip's rows or lane (F2).
 */
const UNRECORDABLE_CHAINS: LiveCaptureRow[] = [
    { name: 'a nudge then a start trim of an audio clip', seed: seedAudioClip, batch: [nudgeBy(1), trimStartTo(2)] },
    {
        name: 'a start trim then a slip of an audio clip',
        seed: seedAudioClip,
        batch: [
            trimStartTo(2),
            { type: 'slipClipContent', payload: { clipId: CLIP_ID, clipType: 'audio', offset: 1 } },
        ],
    },
    {
        name: 'an end trim then a start trim of an audio clip',
        seed: seedAudioClip,
        batch: [{ type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat: 6 } }, trimStartTo(2)],
    },
    {
        name: 'a slip then a start trim of an audio clip',
        seed: seedAudioClip,
        batch: [
            { type: 'slipClipContent', payload: { clipId: CLIP_ID, clipType: 'audio', offset: 1 } },
            trimStartTo(2),
        ],
    },
    {
        name: 'a split, a nudge of the lane-owning fragment, then two renames of it',
        seed: seedMidiClipWithLane,
        batch: [
            splitAt(4),
            nudgeBy(1),
            { type: 'renameClip', payload: { clipId: CLIP_ID, name: 'a' } },
            { type: 'renameClip', payload: { clipId: CLIP_ID, name: 'b' } },
        ],
    },
    {
        name: 'a split, a looped start trim past one loop length, then a slip of the fragment',
        seed: seedLoopedMidiClip,
        batch: [splitAt(8), trimStartTo(5), midiSlipTo(1)],
    },
];

const MIDI_CLIP_PLACEMENT = { startBeat: 0, endBeat: 8 };

/**
 * Fresh batches whose edit carries the expectation a recorded inverse or redo carries. The expectation holds, so
 * only the fresh admission conditions can refuse them: a payload never claims to replay a recorded step.
 */
const FRESH_GUARDED_ROWS: LiveCaptureRow[] = [
    {
        name: 'a rename guarded by the current name before a removal of the clip',
        seed: seedMidiClip,
        batch: [
            { type: 'renameClip', payload: { clipId: CLIP_ID, name: 'Renamed', expectedName: 'Intro' } },
            { type: 'removeClip', payload: { clipId: CLIP_ID } },
        ],
    },
    {
        name: 'a nudge guarded by its start before a split of a clip with a clip-scoped lane',
        seed: seedMidiClipWithLane,
        batch: [{ type: 'nudgeClip', payload: { clipId: CLIP_ID, beats: 1, expectedStartBeat: 0 } }, splitAt(5)],
    },
    {
        name: 'a nudge guarded by its placement before a split of a clip with a clip-scoped lane',
        seed: seedMidiClipWithLane,
        batch: [
            { type: 'nudgeClip', payload: { clipId: CLIP_ID, beats: 1, expectedPlacement: MIDI_CLIP_PLACEMENT } },
            splitAt(5),
        ],
    },
    {
        name: 'a nudge guarded by its start of the lane-owning fragment of a split',
        seed: seedMidiClipWithLane,
        batch: [splitAt(4), { type: 'nudgeClip', payload: { clipId: CLIP_ID, beats: 1, expectedStartBeat: 0 } }],
    },
    {
        name: 'a nudge guarded by its placement of the lane-owning fragment of a split',
        seed: seedMidiClipWithLane,
        batch: [
            splitAt(4),
            {
                type: 'nudgeClip',
                payload: { clipId: CLIP_ID, beats: 1, expectedPlacement: { startBeat: 0, endBeat: 4 } },
            },
        ],
    },
];

/**
 * Batches whose grouped undo replays a recorded edit beside an action the fresh conditions would not admit as its
 * neighbour (the undo of a rename beside the restore of the split after it), so they pass only as recorded steps.
 */
const RECORDED_REPLAY_ROWS: LiveCaptureRow[] = [
    {
        name: 'a rename then a split of the clip',
        seed: seedMidiClip,
        batch: [{ type: 'renameClip', payload: { clipId: CLIP_ID, name: 'Renamed' } }, splitAt(4)],
    },
    {
        name: 'a nudge then a split of the clip',
        seed: seedMidiClip,
        batch: [nudgeBy(1), splitAt(5)],
    },
];

/** A deterministic generator, so a failing batch reproduces from its seed. */
function createRandom(seed: number): () => number {
    let state = seed;
    return () => {
        state = (state + 0x6d2b79f5) | 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    };
}

function pick<Item>(random: () => number, items: readonly Item[]): Item {
    const item = items[Math.floor(random() * items.length)];
    if (item === undefined) {
        throw new Error('Expected a non-empty pool');
    }
    return item;
}

type GeneratedBatch = { kind: ClipKind; label: string; batch: AppAction[] };

function labelOf(action: AppAction): string {
    const values = Object.entries(action.payload ?? {})
        .filter(([key]) => key !== 'clipId')
        .map(([, value]) => JSON.stringify(value));
    return `${action.type}(${values.join(', ')})`;
}

/**
 * Batches of two or three actions on one clip, each holding at least one clip edit, drawn from every edit, two
 * splits, a second nudge and rename, a duplicate and a note added to the clip.
 */
function generateBatches(seed: number, count: number): GeneratedBatch[] {
    const random = createRandom(seed);
    return Array.from({ length: count }, () => {
        const kind = pick(random, ALL_KINDS);
        const edits = EDIT_NAMES.map((edit) => editOf(edit, kind));
        const pool: AppAction[] = [
            ...edits,
            splitAt(CLIP_KINDS[kind].splitBeat),
            splitAt(2),
            nudgeBy(-1),
            { type: 'renameClip', payload: { clipId: CLIP_ID, name: 'Other' } },
            { type: 'duplicateClip', payload: { clipId: CLIP_ID } },
            addNote,
        ];
        const others = Array.from({ length: 1 + Math.floor(random() * 2) }, () => pick(random, pool));
        const editIndex = Math.floor(random() * (others.length + 1));
        const batch = structuredClone([...others.slice(0, editIndex), pick(random, edits), ...others.slice(editIndex)]);
        return { kind, label: batch.map(labelOf).join(' then '), batch };
    });
}

const GENERATED_BATCHES = generateBatches(7, 60);

type AdmissionObservation =
    | { outcome: 'refused'; refused: boolean; project: ProjectState; entries: number }
    | { outcome: 'committed'; notifications: unknown[]; afterUndo: ProjectState; afterRedo: ProjectState };

/**
 * Runs a batch and observes the outcome the contract allows for it: refused with nothing written and no undo
 * entry, or committed with undo then redo restoring each end state exactly and no warning.
 */
async function observeAdmission(
    batch: AppAction[],
    mode: (typeof BATCH_MODES)[number]
): Promise<{ observed: AdmissionObservation; expected: AdmissionObservation }> {
    const before = captureProject();
    const result = await executeAppActionBatch(batch, mode.options);
    const entries = undoStore.value?.past.length ?? 0;
    if (result.status !== 'committed') {
        return {
            observed: {
                outcome: 'refused',
                refused: result.status === 'rejected' || result.status === 'conflicted',
                project: captureProject(),
                entries,
            },
            expected: { outcome: 'refused', refused: true, project: before, entries: 0 },
        };
    }
    const after = captureProject();
    await undoAll(mode.atomic ? 1 : entries);
    const afterUndo = captureProject();
    await redoAll(mode.atomic ? 1 : entries);
    return {
        observed: { outcome: 'committed', notifications: [...notifications], afterUndo, afterRedo: captureProject() },
        expected: { outcome: 'committed', notifications: [], afterUndo: before, afterRedo: after },
    };
}

function seedLoopedAudioClipWithNoStoredLoop(): void {
    seedAudioClip();
    const track = trackStore.value?.tracks[0];
    const clip = clipA();
    if (!track || !clip) {
        throw new Error('Expected the seeded audio clip');
    }
    const looped = { ...clip, loopEnabled: true };
    delete looped.loopLength;
    delete looped.loopOriginBeat;
    trackStore.set({ ...trackStore.value!, tracks: [{ ...track, clips: [looped] }] });
    flushAutomergeStorageWrites();
}

/**
 * Leaves the project as it was before the trim, with a keyless leftward trim from old history and
 * the recorded redo of the MIDI split that followed it waiting to be redone. Returns the split's id.
 */
async function seedLegacyTrimAndSplitRedo(group?: { groupId: string; groupLabel: string }): Promise<string> {
    seedMidiClip({ startBeat: 6, endBeat: 12, loopEnabled: true, loopLength: LOOP_LENGTH_BEATS });
    const clip = clipA();
    if (!clip) {
        throw new Error('Expected the seeded MIDI clip');
    }
    delete clip.loopOriginBeat;
    midiStore.set({
        probabilitySeed: 1,
        notesByClipId: {
            [CLIP_ID]: [
                { id: 'legacy-note-one', pitch: 60, startBeat: 3, duration: 1, velocity: 80 },
                { id: 'legacy-note-two', pitch: 64, startBeat: 5, duration: 1, velocity: 90 },
            ],
        },
        ccByClipId: {},
        pitchBendByClipId: {},
    });
    flushAutomergeStorageWrites();
    const beforeTracks = structuredClone(trackStore.value);
    const beforeMidi = structuredClone(midiStore.value);

    const trimResult = await executeAppActionBatch([trimStartTo(4)], {
        ...ATOMIC_OPTIONS,
        undoEntryIds: ['legacy-trim-source'],
        skipUndo: true,
    });
    if (trimResult.status !== 'committed') {
        throw new Error(`Expected the source trim to commit, got ${trimResult.status}`);
    }
    flushAutomergeStorageWrites();

    await executeAppAction({ type: 'splitClip', payload: { clipId: CLIP_ID, beat: 8 } });
    flushAutomergeStorageWrites();
    const capturedSplit = undoHistoryStore.value?.past.at(-1);
    if (capturedSplit?.kind !== 'action' || capturedSplit.redoAction?.type !== 'restoreClipSplitState') {
        throw new Error('Expected the split redo snapshot');
    }
    const splitEntry = structuredClone(capturedSplit);

    clearUndoHistory();
    if (!beforeTracks || !beforeMidi) {
        throw new Error('Expected the pre-trim project state');
    }
    trackStore.set(structuredClone(beforeTracks));
    midiStore.set(structuredClone(beforeMidi));
    flushAutomergeStorageWrites();

    undoHistoryStore.set({
        past: [],
        future: [
            {
                kind: 'action',
                id: 'legacy-leftward-trim',
                label: 'Trim clip start',
                timestamp: 1,
                source: 'manual',
                ...group,
                action: trimStartTo(4),
                inverseAction: trimStartTo(6),
                redoAction: trimStartTo(4),
            },
            { ...splitEntry, ...group },
        ],
    });
    return splitEntry.id;
}

describe('clip edits batched with actions the plan does not project', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        Container.clear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('clip edit batch undo');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getTransportHandlers());
        registerHandlerMap(getMacroHandlers());
        registerHandlerMap(getMidiNoteTransformHandlers());
        automationStore.set({ lanes: [] });
        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', (notification) => {
            notifications.push(notification);
        });
        setNotificationEventBus(notificationEventBus);
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        transportStore.set({ ...defaultTransportState, tempo: 120, isPlaying: false, isRecording: false });
        tempoMapStore.set({ changes: [] });
        takeLaneStore.set({ lanes: [] });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        unsubscribeFromNotifications();
        Container.clear();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        takeLaneStore.set({ lanes: [] });
        automationStore.set({ lanes: [] });
        transportStore.set(defaultTransportState);
        tempoMapStore.set({ changes: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    describe.each([
        { name: 'neither offset own key', omitOffsetKeys: true },
        { name: 'explicit zero offsets', omitOffsetKeys: false },
    ])('an atomic start trim of a MIDI clip with $name', ({ omitOffsetKeys }) => {
        it('undoes and redoes the exact clip record', async () => {
            seedMidiClip({}, omitOffsetKeys);
            const before = structuredClone(clipA());

            const result = await executeAppActionBatch([trimStartTo(2)], ATOMIC_OPTIONS);
            const trimmed = structuredClone(clipA());
            await undo();
            const restored = structuredClone(clipA());
            await redo();

            expect(result.status).toBe('committed');
            expect(trimmed).toMatchObject({ startBeat: 2, audioOffsetBeats: 2, midiOffsetBeats: 2 });
            expect(restored).toEqual(before);
            expect(clipA()).toEqual(trimmed);
            expect(notifications).toEqual([]);
        });
    });

    describe.each(midiEdits)('$name after a split of the clip', ({ edit }) => {
        it('records an inverse, and undo then redo restore each end state with no warning', async () => {
            seedMidiClip();
            const { observed, expected } = await runBatchRoundTrip([split, edit]);
            expect(observed).toEqual(expected);
        });
    });

    // A trim of the end to beat 3 leaves no beat 4 to split at.
    describe.each(midiEdits.filter(({ name }) => name !== 'trimClipEnd'))(
        '$name before a split of the clip',
        ({ edit }) => {
            it('splits the edited clip, and undo then redo restore each end state with no warning', async () => {
                seedMidiClip();
                const { observed, expected } = await runBatchRoundTrip([edit, split]);
                expect(observed).toEqual(expected);
            });
        }
    );

    describe.each(midiEdits.filter(({ name }) => name !== 'trimClipEnd'))(
        '$name before a split of the clip in an atomic batch',
        ({ edit }) => {
            it('replays its grouped undo and redo through batch validation with no warning', async () => {
                seedMidiClip();
                const { observed, expected } = await runBatchRoundTrip([edit, split], { atomic: true });
                expect(observed).toEqual(expected);
            });
        }
    );

    describe('a start trim of a looped MIDI clip before a split of it', () => {
        const batchOf = (newStartBeat: number): AppAction[] => [
            { type: 'trimClipStart', payload: { clipId: CLIP_ID, newStartBeat } },
            { type: 'splitClip', payload: { clipId: CLIP_ID, beat: 8 } },
        ];
        // A trim past one loop length wraps the offset and shifts the stored rows, which the plan does not carry.
        const SHIFTING_TRIM_START = 5;
        const NON_SHIFTING_TRIM_START = 2;

        it.each([
            {
                mode: 'atomic',
                options: ATOMIC_OPTIONS,
                status: 'rejected',
            },
            // Without compensation required, the split's own validation refuses the batch as a conflict.
            { mode: 'non-atomic', options: { source: 'prompt' }, status: 'conflicted' },
        ] as const)('refuses the $mode batch when the trim shifts the stored rows', async ({ options, status }) => {
            seedLoopedMidiClip();
            const before = captureProject();

            const result = await executeAppActionBatch(batchOf(SHIFTING_TRIM_START), options);

            expect(result.status).toBe(status);
            expect(captureProject()).toEqual(before);
            expect(undoStore.value?.past).toHaveLength(0);
        });

        it('commits and undoes exactly when the trim shifts no rows', async () => {
            seedLoopedMidiClip();
            const { observed, expected } = await runBatchRoundTrip(batchOf(NON_SHIFTING_TRIM_START), { atomic: true });
            expect(observed).toEqual(expected);
            expect(clipA()).toMatchObject({ startBeat: NON_SHIFTING_TRIM_START, endBeat: 8 });
        });
    });

    describe.each(LIVE_CAPTURE_REFUSED_ROWS)('$name', ({ seed, batch }) => {
        it.each(BATCH_MODES)('refuses the $mode batch with nothing written and no undo entry', async (mode) => {
            seed();
            const before = captureProject();

            const result = await executeAppActionBatch(batch, mode.options);

            expect({
                status: result.status,
                project: captureProject(),
                entries: undoStore.value?.past.length ?? 0,
            }).toEqual({ status: mode.refusedStatus, project: before, entries: 0 });
        });
    });

    describe.each(LIVE_CAPTURE_EXACT_ROWS)('$name', ({ seed, batch }) => {
        it.each(BATCH_MODES)('commits the $mode batch and undoes and redoes it exactly', async (mode) => {
            seed();
            const { observed, expected } = await runBatchRoundTrip(batch, { atomic: mode.atomic });
            expect(observed).toEqual(expected);
        });
    });

    describe.each(SPLIT_THEN_LIVE_CAPTURE_MOVE_ROWS)('$name', ({ seed, batch }) => {
        it.each(BATCH_MODES)('refuses the $mode batch with nothing written and no undo entry', async (mode) => {
            seed();
            const before = captureProject();

            const result = await executeAppActionBatch(batch, mode.options);

            expect({
                status: result.status,
                project: captureProject(),
                entries: undoStore.value?.past.length ?? 0,
            }).toEqual({ status: 'conflicted', project: before, entries: 0 });
        });
    });

    describe.each(RIGHT_FRAGMENT_EDITS)('$name of the right fragment a split in the batch mints', ({ edit }) => {
        it.each(BATCH_MODES)('refuses the $mode batch with nothing written and no undo entry', async (mode) => {
            seedMidiClipWithLane();
            const before = captureProject();

            const result = await executeAppActionBatch(
                [{ type: 'splitClip', payload: { clipId: CLIP_ID, beat: 4, rightClipId: RIGHT_CLIP_ID } }, edit],
                mode.options
            );

            expect({
                status: result.status,
                project: captureProject(),
                entries: undoStore.value?.past.length ?? 0,
            }).toEqual({ status: mode.refusedStatus, project: before, entries: 0 });
        });
    });

    describe('a rename of the copy a duplicate in the batch mints', () => {
        it.each(BATCH_MODES)('refuses the $mode batch with nothing written and no undo entry', async (mode) => {
            seedMidiClip();
            const before = captureProject();

            const result = await executeAppActionBatch(
                [
                    { type: 'duplicateClip', payload: { clipId: CLIP_ID, targetClipId: RIGHT_CLIP_ID } },
                    { type: 'renameClip', payload: { clipId: RIGHT_CLIP_ID, name: 'Renamed' } },
                ],
                mode.options
            );

            expect({
                status: result.status,
                project: captureProject(),
                entries: undoStore.value?.past.length ?? 0,
            }).toEqual({ status: mode.refusedStatus, project: before, entries: 0 });
        });
    });

    // The plan does not project a duplicate, so no edit of its source records an inverse the plan can vouch for.
    describe.each(midiEdits)('$name after a duplicate of the clip', ({ edit }) => {
        it.each(BATCH_MODES)('refuses the $mode batch with nothing written and no undo entry', async (mode) => {
            seedMidiClip();
            const before = captureProject();

            const result = await executeAppActionBatch(
                [{ type: 'duplicateClip', payload: { clipId: CLIP_ID } }, edit],
                mode.options
            );

            expect({
                refused: result.status === 'rejected' || result.status === 'conflicted',
                project: captureProject(),
                entries: undoStore.value?.past.length ?? 0,
            }).toEqual({ refused: true, project: before, entries: 0 });
        });
    });

    it('fades an audio clip after a split of it and restores it on undo', async () => {
        seedAudioClip();
        const { observed, expected } = await runBatchRoundTrip([
            split,
            { type: 'setClipFade', payload: { clipId: CLIP_ID, fadeInBeats: 1, fadeOutBeats: 1 } },
        ]);
        expect(observed).toEqual(expected);
    });

    it('splits an audio clip after a trim of its end and restores it on undo', async () => {
        seedAudioClip();
        const { observed, expected } = await runBatchRoundTrip([
            { type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat: 5 } },
            { type: 'splitClip', payload: { clipId: CLIP_ID, beat: 3 } },
        ]);
        expect(observed).toEqual(expected);
        expect(clipA()).toMatchObject({ startBeat: 0, endBeat: 3 });
    });

    it('replays a legacy no-loopChange end trim without minting loop fields', async () => {
        seedLoopedAudioClipWithNoStoredLoop();
        const trim: AppAction = { type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat: 5 } };

        const result = await executeAppActionBatch([trim], {
            ...ATOMIC_OPTIONS,
            undoEntryIds: ['legacy-trim'],
            skipUndo: true,
        });

        expect(result.status).toBe('committed');
        expect(clipA()).toMatchObject({ startBeat: 0, endBeat: 5, loopEnabled: true });
        expect(Object.hasOwn(clipA() ?? {}, 'loopLength')).toBe(false);
        expect(Object.hasOwn(clipA() ?? {}, 'loopOriginBeat')).toBe(false);
    });

    it('splits after a grouped legacy end trim with the loop the trimmed clip played', async () => {
        seedLoopedAudioClipWithNoStoredLoop();

        const result = await executeAppActionBatch(
            [
                { type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat: 5 } },
                { type: 'splitClip', payload: { clipId: CLIP_ID, beat: 3 } },
            ],
            { ...ATOMIC_OPTIONS, undoEntryIds: ['legacy-trim', 'recorded-split'], skipUndo: true }
        );

        expect(result.status).toBe('committed');
        const left = clipA();
        const right = trackStore.value?.tracks[0]?.clips.find((clip) => clip.id !== CLIP_ID);
        // An audio split stores the repeat grid on both fragments. A trim that had minted the
        // pre-trim loop would leave a length of 8 here.
        expect(left).toMatchObject({ startBeat: 0, endBeat: 3, loopEnabled: true, loopLength: 5, loopOriginBeat: 0 });
        expect(right).toMatchObject({ startBeat: 3, endBeat: 5, loopEnabled: true, loopLength: 5, loopOriginBeat: 0 });
    });

    it('redoes a legacy keyless leftward trim and then its MIDI split with no minted anchor', async () => {
        await seedLegacyTrimAndSplitRedo();

        await redo();
        await redo();

        const left = clipA();
        const right = trackStore.value?.tracks[0]?.clips.find((candidate) => candidate.id !== CLIP_ID);
        expect(left).toMatchObject({ startBeat: 4, endBeat: 8, loopEnabled: true });
        expect(Object.hasOwn(left ?? {}, 'loopOriginBeat')).toBe(false);
        // A split of a looped MIDI clip anchors its right fragment at the source's start.
        expect(right).toMatchObject({ startBeat: 8, endBeat: 12, loopEnabled: true, loopOriginBeat: 4 });
    });

    it('refuses to redo that trim and split as one group, writing nothing', async () => {
        const splitEntryId = await seedLegacyTrimAndSplitRedo({
            groupId: 'legacy-leftward-split-group',
            groupLabel: 'Legacy leftward trim then split',
        });
        const before = captureProject();

        await redo();

        expect(captureProject()).toEqual(before);
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(undoHistoryStore.value?.future.map((entry) => entry.id)).toEqual(['legacy-leftward-trim', splitEntryId]);
    });

    it('undoes a grouped recorded keyless leftward trim after an earlier anchor-minting trim restores it', async () => {
        seedMidiClip({ startBeat: 6, endBeat: 14, loopEnabled: true, loopLength: LOOP_LENGTH_BEATS });
        const clip = clipA();
        if (!clip) {
            throw new Error('Expected the seeded MIDI clip');
        }
        delete clip.loopOriginBeat;
        flushAutomergeStorageWrites();
        const before = structuredClone(clip);

        const result = await executeAppActionBatch([trimStartTo(10), trimStartTo(4)], {
            ...ATOMIC_OPTIONS,
            undoEntryIds: ['anchor-minting-trim', 'recorded-leftward-trim'],
        });
        expect(result.status).toBe('committed');
        expect(clipA()).toMatchObject({ startBeat: 4, loopOriginBeat: 6 });

        await undo();
        expect(clipA()).toEqual(before);

        await redo();
        expect(clipA()).toMatchObject({ startBeat: 4, loopOriginBeat: 6 });
    });

    it('undoes a grouped recorded keyless leftward trim after a content-offset anchor mint restores it', async () => {
        seedMidiClip({
            startBeat: 6,
            endBeat: 14,
            loopEnabled: true,
            loopLength: LOOP_LENGTH_BEATS,
            midiOffsetBeats: 2,
        });
        const clip = clipA();
        if (!clip) {
            throw new Error('Expected the seeded MIDI clip');
        }
        delete clip.loopOriginBeat;
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: {
                [CLIP_ID]: [{ id: 'pre-offset-note', pitch: 60, startBeat: 1, duration: 1, velocity: 80 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        flushAutomergeStorageWrites();
        const before = structuredClone(clip);

        const result = await executeAppActionBatch([trimStartTo(10), trimStartTo(4)], {
            ...ATOMIC_OPTIONS,
            undoEntryIds: ['content-offset-anchor-mint', 'content-offset-leftward-trim'],
        });
        expect(result.status).toBe('committed');
        expect(clipA()).toMatchObject({ startBeat: 4, loopOriginBeat: 4 });

        await undo();
        expect(clipA()).toEqual(before);

        await redo();
        expect(clipA()).toMatchObject({ startBeat: 4, loopOriginBeat: 4 });
    });

    it('splits an audio clip after a fade of it and restores it on undo', async () => {
        seedAudioClip();
        const { observed, expected } = await runBatchRoundTrip([
            { type: 'setClipFade', payload: { clipId: CLIP_ID, fadeInBeats: 1, fadeOutBeats: 1 } },
            split,
        ]);
        expect(observed).toEqual(expected);
    });

    describe('batched clip nudge automation undo accuracy (#7725)', () => {
        function seedMidiClipWithPoints(startBeat: number, endBeat: number, beats: number[]): void {
            seedMidiClip({ startBeat, endBeat });
            automationStore.set({
                lanes: [
                    {
                        id: 'clip-lane',
                        trackId: 'track-1',
                        clipId: CLIP_ID,
                        parameterId: 'gain',
                        parameterName: 'Gain',
                        points: beats.map((beat, index) => ({
                            id: `pt-${index + 1}`,
                            beat,
                            value: (index + 1) / (beats.length + 1),
                            curve: 'linear' as const,
                            tension: 0,
                        })),
                        objects: [],
                        visible: true,
                        enabled: true,
                        collapsed: false,
                        minValue: 0,
                        maxValue: 1,
                    },
                ],
            });
            flushAutomergeStorageWrites();
        }

        function readStoreLaneBeats(): number[] {
            const lane = automationStore.value?.lanes.find((candidate) => candidate.clipId === CLIP_ID);
            return (lane?.points ?? []).map((point) => point.beat);
        }

        function readCrdtLaneBeats(): number[] {
            const doc = getCrdtDoc<{
                automation?: { lanes?: Array<{ clipId?: string; points: Array<{ beat: number }> }> };
            }>('root');
            const lane = doc?.automation?.lanes?.find((candidate) => candidate.clipId === CLIP_ID);
            return (lane?.points ?? []).map((point) => point.beat);
        }

        function readUndoNudgePayloads(): Array<Extract<AppAction, { type: 'nudgeClip' }>['payload']> {
            const entries = undoHistoryStore.value?.past ?? [];
            return entries
                .filter(
                    (
                        entry
                    ): entry is Extract<(typeof entries)[number], { kind: 'action' }> & {
                        inverseAction: Extract<AppAction, { type: 'nudgeClip' }>;
                    } =>
                        entry.kind === 'action' &&
                        entry.groupId === ATOMIC_OPTIONS.groupId &&
                        entry.inverseAction?.type === 'nudgeClip'
                )
                .map((entry) => entry.inverseAction.payload);
        }

        it('restores exact pre-batch automation points after a clamped-to-0 double nudge batch', async () => {
            seedMidiClipWithPoints(1, 9, [0.5, 1.25]);

            const result = await executeAppActionBatch([nudgeBy(-2), nudgeBy(0)], ATOMIC_OPTIONS);
            expect(result.status).toBe('committed');
            expect([clipA()?.startBeat, clipA()?.endBeat]).toEqual([0, 8]);
            expect(readStoreLaneBeats()).toEqual([0, 0.25]);
            expect(readCrdtLaneBeats()).toEqual([0, 0.25]);

            const nudgeInverses = readUndoNudgePayloads();
            expect(nudgeInverses).toHaveLength(2);
            expect(nudgeInverses[0]?.expectedAutomationLanes?.[0]?.points.map((p) => p.beat)).toEqual([0, 0.25]);
            expect(nudgeInverses[0]?.automationLanes?.[0]?.points.map((p) => p.beat)).toEqual([0.5, 1.25]);
            expect(nudgeInverses[1]?.expectedAutomationLanes?.[0]?.points.map((p) => p.beat)).toEqual([0, 0.25]);
            expect(nudgeInverses[1]?.automationLanes?.[0]?.points.map((p) => p.beat)).toEqual([0, 0.25]);

            await undo();
            expect(notifications).toEqual([]);
            expect([clipA()?.startBeat, clipA()?.endBeat]).toEqual([1, 9]);
            expect(readStoreLaneBeats()).toEqual([0.5, 1.25]);
            expect(readCrdtLaneBeats()).toEqual([0.5, 1.25]);

            await redo();
            expect(notifications).toEqual([]);
            expect([clipA()?.startBeat, clipA()?.endBeat]).toEqual([0, 8]);
            expect(readStoreLaneBeats()).toEqual([0, 0.25]);
            expect(readCrdtLaneBeats()).toEqual([0, 0.25]);
        });

        it('restores exact pre-batch automation points after a trimClipStart then clamped nudgeClip batch', async () => {
            seedMidiClipWithPoints(0, 8, [1]);

            const result = await executeAppActionBatch([trimStartTo(2), nudgeBy(-2)], ATOMIC_OPTIONS);
            expect(result.status).toBe('committed');
            expect([clipA()?.startBeat, clipA()?.endBeat]).toEqual([0, 6]);
            expect(readStoreLaneBeats()).toEqual([0]);
            expect(readCrdtLaneBeats()).toEqual([0]);

            const nudgeInverses = readUndoNudgePayloads();
            expect(nudgeInverses).toHaveLength(1);
            expect(nudgeInverses[0]?.expectedAutomationLanes?.[0]?.points.map((p) => p.beat)).toEqual([0]);
            expect(nudgeInverses[0]?.automationLanes?.[0]?.points.map((p) => p.beat)).toEqual([1]);

            await undo();
            expect(notifications).toEqual([]);
            expect([clipA()?.startBeat, clipA()?.endBeat]).toEqual([0, 8]);
            expect(readStoreLaneBeats()).toEqual([1]);
            expect(readCrdtLaneBeats()).toEqual([1]);

            await redo();
            expect(notifications).toEqual([]);
            expect([clipA()?.startBeat, clipA()?.endBeat]).toEqual([0, 6]);
            expect(readStoreLaneBeats()).toEqual([0]);
            expect(readCrdtLaneBeats()).toEqual([0]);
        });

        it('chains prefix projections across multiple nudges so clamped points restore exactly', async () => {
            seedMidiClipWithPoints(1, 9, [0.5, 1.25]);

            const result = await executeAppActionBatch([nudgeBy(-2), nudgeBy(1)], ATOMIC_OPTIONS);
            expect(result.status).toBe('committed');
            expect([clipA()?.startBeat, clipA()?.endBeat]).toEqual([1, 9]);
            expect(readStoreLaneBeats()).toEqual([1, 1.25]);
            expect(readCrdtLaneBeats()).toEqual([1, 1.25]);

            const nudgeInverses = readUndoNudgePayloads();
            expect(nudgeInverses).toHaveLength(2);
            expect(nudgeInverses[0]?.expectedAutomationLanes?.[0]?.points.map((p) => p.beat)).toEqual([0, 0.25]);
            expect(nudgeInverses[0]?.automationLanes?.[0]?.points.map((p) => p.beat)).toEqual([0.5, 1.25]);
            expect(nudgeInverses[1]?.expectedAutomationLanes?.[0]?.points.map((p) => p.beat)).toEqual([1, 1.25]);
            expect(nudgeInverses[1]?.automationLanes?.[0]?.points.map((p) => p.beat)).toEqual([0, 0.25]);

            await undo();
            expect(notifications).toEqual([]);
            expect([clipA()?.startBeat, clipA()?.endBeat]).toEqual([1, 9]);
            expect(readStoreLaneBeats()).toEqual([0.5, 1.25]);
            expect(readCrdtLaneBeats()).toEqual([0.5, 1.25]);

            await redo();
            expect(notifications).toEqual([]);
            expect([clipA()?.startBeat, clipA()?.endBeat]).toEqual([1, 9]);
            expect(readStoreLaneBeats()).toEqual([1, 1.25]);
            expect(readCrdtLaneBeats()).toEqual([1, 1.25]);
        });

        it('refuses undo when a peer mutates the clip automation lane after a batched trim and nudge', async () => {
            seedMidiClipWithPoints(0, 8, [1]);

            const result = await executeAppActionBatch([trimStartTo(2), nudgeBy(-2)], ATOMIC_OPTIONS);
            expect(result.status).toBe('committed');
            expect([clipA()?.startBeat, clipA()?.endBeat]).toEqual([0, 6]);

            const current = automationStore.value;
            if (!current) {
                throw new Error('Expected automation store state');
            }
            automationStore.set({
                lanes: current.lanes.map((lane) => ({
                    ...lane,
                    points: lane.points.map((point) => ({ ...point, beat: 3 })),
                })),
            });
            flushAutomergeStorageWrites();

            await undo();

            expect([clipA()?.startBeat, clipA()?.endBeat]).toEqual([0, 6]);
            expect(readStoreLaneBeats()).toEqual([3]);
            expect(readCrdtLaneBeats()).toEqual([3]);
            expect(notifications).toEqual([
                expect.objectContaining({ level: 'warning', message: expect.stringContaining('Cannot undo') }),
            ]);
        });

        it('refuses undo when a peer mutates the clip automation lane after a batched nudge and trim', async () => {
            seedMidiClipWithPoints(1, 9, [0.5, 1.25]);

            const result = await executeAppActionBatch([nudgeBy(-2), trimStartTo(2)], ATOMIC_OPTIONS);
            expect(result.status).toBe('committed');
            expect([clipA()?.startBeat, clipA()?.endBeat]).toEqual([2, 8]);

            const current = automationStore.value;
            if (!current) {
                throw new Error('Expected automation store state');
            }
            automationStore.set({
                lanes: current.lanes.map((lane) => ({
                    ...lane,
                    points: lane.points.map((point, index) => ({ ...point, beat: index === 0 ? 4 : 5 })),
                })),
            });
            flushAutomergeStorageWrites();

            await undo();

            expect([clipA()?.startBeat, clipA()?.endBeat]).toEqual([2, 8]);
            expect(readStoreLaneBeats()).toEqual([4, 5]);
            expect(readCrdtLaneBeats()).toEqual([4, 5]);
            expect(notifications).toEqual([
                expect.objectContaining({ level: 'warning', message: expect.stringContaining('Cannot undo') }),
            ]);
        });
    });

    describe('edits a peer makes are still refused', () => {
        it('refuses the undo of a rename after a peer renamed the clip', async () => {
            seedMidiClip();
            await executeAppActionBatch(
                [split, { type: 'renameClip', payload: { clipId: CLIP_ID, name: 'Renamed' } }],
                { source: 'prompt' }
            );
            renameClip(CLIP_ID, 'Peer');

            await undo();

            expect(clipA()?.name).toBe('Peer');
            expect(notifications).toEqual([
                expect.objectContaining({ level: 'warning', message: expect.stringContaining('Cannot undo') }),
            ]);
        });

        it('refuses the redo of a nudge after a peer moved the clip start', async () => {
            seedMidiClip();
            await executeAppActionBatch(
                [
                    { type: 'renameClip', payload: { clipId: CLIP_ID, name: 'Renamed' } },
                    { type: 'nudgeClip', payload: { clipId: CLIP_ID, beats: 1 } },
                ],
                { source: 'prompt' }
            );
            await undo();
            expect(clipA()?.startBeat).toBe(0);
            nudgeClip(CLIP_ID, 2);

            await redo();

            expect(clipA()?.startBeat).toBe(2);
            expect(notifications).toEqual([
                expect.objectContaining({ level: 'warning', message: expect.stringContaining('Cannot redo') }),
            ]);
        });

        it('refuses a split whose clip a peer edited before the batch validated', async () => {
            seedMidiClip();
            const before = captureProject();

            const result = await executeAppActionBatch(
                [{ type: 'trimClipEnd', payload: { clipId: CLIP_ID, newEndBeat: 6 } }, split],
                {
                    source: 'prompt',
                    preExecutionValidation: () => {
                        renameClip(CLIP_ID, 'Peer');
                        return null;
                    },
                }
            );

            expect(result.status).toBe('conflicted');
            expect(captureProject()).toEqual({ ...before, clips: [{ ...before.clips[0], name: 'Peer' }] });
        });
    });

    describe('the admission contract of a clip edit in a batch', () => {
        describe.each(admissionRows(true))('$edit of a $kind clip $shape', ({ seed, batch }) => {
            it.each(BATCH_MODES)('commits the $mode batch and undoes and redoes it exactly', async (mode) => {
                seed();
                const { observed, expected } = await runBatchRoundTrip(batch, { atomic: mode.atomic });
                expect(observed).toEqual(expected);
            });
        });

        describe.each(admissionRows(false))('$edit of a $kind clip $shape', ({ seed, batch }) => {
            it.each(BATCH_MODES)('refuses the $mode batch with nothing written and no undo entry', async (mode) => {
                seed();
                const before = captureProject();

                const result = await executeAppActionBatch(batch, mode.options);

                expect({
                    refused: result.status === 'rejected' || result.status === 'conflicted',
                    project: captureProject(),
                    entries: undoStore.value?.past.length ?? 0,
                }).toEqual({ refused: true, project: before, entries: 0 });
            });
        });

        describe.each(UNRECORDABLE_CHAINS)('$name', ({ seed, batch }) => {
            it.each(BATCH_MODES)('refuses the $mode batch with nothing written and no undo entry', async (mode) => {
                seed();
                const before = captureProject();

                const result = await executeAppActionBatch(batch, mode.options);

                expect({
                    refused: result.status === 'rejected' || result.status === 'conflicted',
                    project: captureProject(),
                    entries: undoStore.value?.past.length ?? 0,
                }).toEqual({ refused: true, project: before, entries: 0 });
            });
        });

        describe.each(FRESH_GUARDED_ROWS)('$name', ({ seed, batch }) => {
            it.each(BATCH_MODES)('refuses the $mode batch with nothing written and no undo entry', async (mode) => {
                seed();
                const before = captureProject();

                const result = await executeAppActionBatch(batch, mode.options);

                expect({
                    refused: result.status === 'rejected' || result.status === 'conflicted',
                    project: captureProject(),
                    entries: undoStore.value?.past.length ?? 0,
                }).toEqual({ refused: true, project: before, entries: 0 });
            });
        });

        describe.each(RECORDED_REPLAY_ROWS)('$name', ({ seed, batch }) => {
            it('replays the atomic batch through its grouped undo and redo exactly', async () => {
                seed();
                const { observed, expected } = await runBatchRoundTrip(batch, { atomic: true });
                expect(observed).toEqual(expected);
            });

            it('replays the macro playing it through its grouped undo and redo exactly', async () => {
                seed();
                const before = captureProject();
                macroStore.set({
                    macros: [{ id: 'macro-1', name: 'Clip edits', actions: batch, createdAt: 0 }],
                    recording: false,
                    currentRecording: [],
                });

                await executeAppAction({ type: 'playMacro', payload: { macroId: 'macro-1' } });
                const played = captureProject();
                await undo();
                const afterUndo = captureProject();
                await redo();

                expect({ notifications, afterUndo, afterRedo: captureProject() }).toEqual({
                    notifications: [],
                    afterUndo: before,
                    afterRedo: played,
                });
                expect(played).not.toEqual(before);
            });
        });

        describe.each(GENERATED_BATCHES)('$label on a $kind clip', ({ kind, batch }) => {
            it.each(BATCH_MODES)(
                'either refuses the $mode batch with nothing written or undoes and redoes it exactly',
                async (mode) => {
                    CLIP_KINDS[kind].seed();
                    const { observed, expected } = await observeAdmission(batch, mode);
                    expect(observed).toEqual(expected);
                }
            );
        });
    });
});
