import { expect } from 'vitest';

import { defaultTrackState, trackStore, type Track } from '#/modules/Arrangement/stores';
import { createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { getMidiInputTrack, getMidiInputTrackOwnerId, setMidiInputTrack } from '#/modules/MIDI/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { type Slice1DivergedFixture } from './drumPreviewBranchConflictFixtures';

const AUDIO_TRACK_ID = 'tsf-audio';
const MIDI_TRACK_ID = 'tsf-midi';

type Snapshot = {
    tracks: typeof trackStore.value;
    midiInputTrackId: string | null;
    midiInputOwnerId: string | null;
};

function captureSnapshot(): Snapshot {
    return {
        tracks: structuredClone(trackStore.value),
        midiInputTrackId: getMidiInputTrack(),
        midiInputOwnerId: getMidiInputTrackOwnerId(),
    };
}

function restoreSnapshot(snapshot: Snapshot): void {
    setTrackStoreState(snapshot.tracks ?? { ...defaultTrackState, tracks: [] });
    setMidiInputTrack(snapshot.midiInputTrackId, snapshot.midiInputOwnerId);
}

function seedWorld(audioOverrides: Partial<Track> = {}): void {
    const audioTrack: Track = {
        ...createTrack({ id: AUDIO_TRACK_ID, name: 'Audio', kind: 'audio', withoutDefaultDevice: true }),
        armed: false,
        soloed: true,
        disabled: false,
        hidden: false,
        automationMode: 'latch',
        height: 120,
        ...audioOverrides,
    };
    const midiTrack: Track = {
        ...createTrack({ id: MIDI_TRACK_ID, name: 'MIDI', kind: 'midi', withoutDefaultDevice: true }),
        armed: false,
    };
    setTrackStoreState({ ...defaultTrackState, tracks: [audioTrack, midiTrack] });
    setMidiInputTrack(MIDI_TRACK_ID, 'tsf-owner-live');
}

function createFixture(options: {
    readonly title: string;
    readonly actionType: string;
    readonly audioOverrides?: Partial<Track>;
    readonly action: AppAction;
}): Slice1DivergedFixture {
    let saved: Snapshot | null = null;
    let seeded: Snapshot | null = null;
    return {
        title: options.title,
        actionType: options.actionType,
        createDivergedAction: () => {
            saved = captureSnapshot();
            seedWorld(options.audioOverrides);
            seeded = captureSnapshot();
            return structuredClone(options.action);
        },
        verifyRefusalNonEffects: () => {
            if (!seeded) {
                throw new Error(`Expected seeded snapshot for ${options.actionType}`);
            }
            expect(trackStore.value).toEqual(seeded.tracks);
            expect(getMidiInputTrack()).toBe(seeded.midiInputTrackId);
            expect(getMidiInputTrackOwnerId()).toBe(seeded.midiInputOwnerId);
        },
        cleanup: () => {
            if (saved) {
                restoreSnapshot(saved);
            }
            saved = null;
            seeded = null;
        },
    };
}

export const TRACK_STATE_FREEZE_CONFLICT_FIXTURES: readonly Slice1DivergedFixture[] = [
    createFixture({
        title: 'armTrack refuses when live armed state diverged from expectedArmed',
        actionType: 'armTrack',
        audioOverrides: { armed: false },
        action: {
            type: 'armTrack',
            payload: {
                trackId: AUDIO_TRACK_ID,
                armed: false,
                expectedArmed: true,
                midiInputTrackId: null,
                expectedMidiInputTrackId: MIDI_TRACK_ID,
                midiInputOwnerId: 'tsf-owner-replay',
                expectedMidiInputOwnerId: 'tsf-owner-live',
            },
        } as AppAction,
    }),
    createFixture({
        title: 'restoreTrackSoloStates refuses when live soloed state diverged',
        actionType: 'restoreTrackSoloStates',
        audioOverrides: { soloed: true },
        action: {
            type: 'restoreTrackSoloStates',
            payload: {
                expected: [{ trackId: AUDIO_TRACK_ID, soloed: false }],
                replacement: [{ trackId: AUDIO_TRACK_ID, soloed: true }],
            },
        },
    }),
    createFixture({
        title: 'restoreTrackDisabled refuses when live disabled state diverged',
        actionType: 'restoreTrackDisabled',
        audioOverrides: { disabled: false },
        action: {
            type: 'restoreTrackDisabled',
            payload: { trackId: AUDIO_TRACK_ID, expected: true, replacement: false },
        },
    }),
    createFixture({
        title: 'hideTrack refuses when live hidden state diverged from expectedHidden',
        actionType: 'hideTrack',
        audioOverrides: { hidden: false },
        action: {
            type: 'hideTrack',
            payload: { trackId: AUDIO_TRACK_ID, hidden: false, expectedHidden: true },
        },
    }),
    createFixture({
        title: 'setAutomationMode refuses when live automationMode diverged from expectedMode',
        actionType: 'setAutomationMode',
        audioOverrides: { automationMode: 'latch' },
        action: {
            type: 'setAutomationMode',
            payload: { trackId: AUDIO_TRACK_ID, mode: 'read', expectedMode: 'write' },
        },
    }),
    createFixture({
        title: 'setTrackHeight refuses when live height diverged from expectedHeight',
        actionType: 'setTrackHeight',
        audioOverrides: { height: 120 },
        action: {
            type: 'setTrackHeight',
            payload: { trackId: AUDIO_TRACK_ID, height: 80, expectedHeight: 200 },
        },
    }),
    createFixture({
        title: 'restoreTrackHeights refuses when live track height diverged',
        actionType: 'restoreTrackHeights',
        audioOverrides: { height: 120 },
        action: {
            type: 'restoreTrackHeights',
            payload: {
                expected: [{ trackId: AUDIO_TRACK_ID, height: 200 }],
                replacement: [{ trackId: AUDIO_TRACK_ID, height: 80 }],
            },
        },
    }),
    createFixture({
        title: 'restoreFreezeState refuses when live freeze take diverged',
        actionType: 'restoreFreezeState',
        audioOverrides: {
            frozen: true,
            frozenBufferId: 'tsf-freeze-peer',
            freezeState: { status: 'frozen', freezeId: 'tsf-freeze-peer', frozenBufferId: 'tsf-freeze-peer' },
        },
        action: {
            type: 'restoreFreezeState',
            payload: {
                trackId: AUDIO_TRACK_ID,
                expected: {
                    frozen: true,
                    frozenBufferId: 'tsf-freeze-old',
                    freezeState: { status: 'frozen', freezeId: 'tsf-freeze-old', frozenBufferId: 'tsf-freeze-old' },
                },
                replacement: {
                    frozen: false,
                    freezeState: { status: 'unfrozen' },
                },
            },
        },
    }),
];
