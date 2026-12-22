import { afterEach, describe, expect, it } from 'vitest';

import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

import { type MidiClipNoteSnapshot } from '../../../events/midiClipDataSnapshots';
import { midiStore } from '../../../stores/midiStore';
import { restoreMidiClipNotes } from '../restoreMidiClipNotes';

type Track = ReturnType<typeof createTrack>;
type Clip = Track['clips'][number];

const BEFORE: MidiClipNoteSnapshot[] = [{ id: 'before', pitch: 60, startBeat: 0, duration: 1, velocity: 90 }];
const AFTER: MidiClipNoteSnapshot[] = [{ id: 'after', pitch: 64, startBeat: 0, duration: 1, velocity: 90 }];

function clip(locked = false): Clip {
    return {
        id: 'clip-held',
        trackId: 'track-a',
        startBeat: 0,
        endBeat: 4,
        name: 'Held',
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#fff',
        locked,
        muted: false,
    };
}

/** A track whose `active` alternative is `clips` and whose other alternative stores `inactive`. */
function track(
    id: string,
    { clips = [], inactive = [], frozen = false }: { clips?: Clip[]; inactive?: Clip[]; frozen?: boolean }
): Track {
    return {
        ...createTrack({ id, kind: 'midi', name: id }),
        frozen,
        clips,
        activeAlternativeId: `${id}-active`,
        alternatives: [
            { id: `${id}-active`, name: 'Active', clips: [...clips] },
            { id: `${id}-inactive`, name: 'Inactive', clips: inactive },
        ],
    };
}

function replay(tracks: Track[]): 'written' | 'no-write' | 'conflict' {
    trackStore.set({ ...defaultTrackState, tracks });
    midiStore.set({ notesByClipId: { 'clip-held': AFTER }, ccByClipId: {}, pitchBendByClipId: {} });
    return restoreMidiClipNotes({
        clipId: 'clip-held',
        notes: BEFORE,
        expectedNotes: AFTER,
        noteTransformReplayGuard: { trackId: 'track-a', expectedTrackFrozen: false, expectedClipLocked: false },
    });
}

describe('restoreMidiClipNotes over the clips a track holds', () => {
    afterEach(() => {
        trackStore.set(defaultTrackState);
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
    });

    it('writes a clip held only by an inactive alternative', () => {
        expect(replay([track('track-a', { inactive: [clip()] })])).toBe('written');
        expect(midiStore.value?.notesByClipId['clip-held']).toEqual(BEFORE);
    });

    it('counts a clip in the active list and the active alternative once, read from the active list', () => {
        const held = track('track-a', { clips: [clip()] });
        // The active alternative's stored copy is refreshed only on a switch, so it can be stale.
        const stale = {
            ...held,
            alternatives: [{ id: held.activeAlternativeId, name: 'Active', clips: [clip(true)] }],
        };

        expect(replay([stale])).toBe('written');
    });

    it.each([
        [
            'the same id on a second track',
            [track('track-a', { clips: [clip()] }), track('track-b', { inactive: [clip()] })],
        ],
        ['a locked held clip', [track('track-a', { inactive: [clip(true)] })]],
        ['a frozen track', [track('track-a', { inactive: [clip()], frozen: true })]],
        ['a held clip that is not MIDI', [track('track-a', { inactive: [{ ...clip(), type: 'audio' }] })]],
    ])('refuses %s', (_name, tracks) => {
        expect(replay(tracks)).toBe('conflict');
        expect(midiStore.value?.notesByClipId['clip-held']).toEqual(AFTER);
    });
});
