/**
 * A note-off the store holds is kept across the loop seam only when its note
 * began before the seam frame and it ends on or after it.
 *
 * Both edges are whole-frame equalities, so each row puts an event exactly on
 * the seam frame. The playhead sits at the region's end, where the ordinary
 * window admits no group at or after the seam, so only the seam rule can keep
 * the held off; an off the rule does not keep is cleared from the store.
 */

import { describe, expect, it } from 'vitest';

import { type AudioGraphMidiNoteEvent } from '../../../models/AudioGraphBackend';
import { loopMidiWindowBatch } from '../loopMidiWindowBatch';
import { type LiveMidiWriterPass, type LiveMidiWriterTarget } from '../nativeLiveMidiWriterState';

const SAMPLE_RATE = 1000;
const SEAM_SECONDS = 2.5;
/** After the row-1 onset, so the wrap replay and the trail window cannot re-admit its note. */
const REGION_START_SECONDS = 1;
const TARGET = { trackId: 'track-1', deviceId: 'device-1' };

function noteEvent(time: number, isNoteOn: boolean): AudioGraphMidiNoteEvent {
    return { time, note: 60, velocity: 100, channel: 0, isNoteOn };
}

/** A pass whose one held entry is the off at index 1, partnered with the onset at index 0. */
function passHolding(onsetSeconds: number, offSeconds: number): LiveMidiWriterPass {
    const slot: LiveMidiWriterTarget = {
        target: TARGET,
        deviceName: 'Plugin',
        trackName: 'Track',
        events: [noteEvent(onsetSeconds, true), noteEvent(offSeconds, false)],
        entryChase: [],
        loopFrameGroups: [
            { frame: Math.round(onsetSeconds * SAMPLE_RATE), firstEventIndex: 0, endEventIndex: 1 },
            { frame: Math.round(offSeconds * SAMPLE_RATE), firstEventIndex: 1, endEventIndex: 2 },
        ],
        loopNotePartners: [1, 0],
        cursor: 2,
        held: 1,
        heldEventIndices: [1],
        saturationReported: false,
    };
    return {
        stripTracks: [],
        carriedStripIds: new Set(),
        sampleRate: SAMPLE_RATE,
        probabilitySeed: 0,
        entrySeconds: 0,
        looping: true,
        loopRegion: { enabled: true, startSeconds: REGION_START_SECONDS, endSeconds: SEAM_SECONDS },
        lastLoopWraps: 0,
        lastClearedBeforeSeconds: 0,
        refusalReported: false,
        targets: [slot],
    };
}

describe('loopMidiWindowBatch seam frame', () => {
    it.each([
        {
            name: 'a held off exactly on the seam frame is released at the seam, so it is kept',
            onsetSeconds: 0.4,
            offSeconds: SEAM_SECONDS,
            expectedClears: [],
            expectedHeld: [1],
        },
        {
            name: 'a held off whose note begins exactly on the seam frame is not released at the seam, so it is cleared',
            onsetSeconds: SEAM_SECONDS,
            offSeconds: 3,
            expectedClears: [{ kind: 'clear-midi', target: TARGET, fromTime: 3, toTime: 3.001 }],
            expectedHeld: [],
        },
    ])('$name', ({ onsetSeconds, offSeconds, expectedClears, expectedHeld }) => {
        const batch = loopMidiWindowBatch(passHolding(onsetSeconds, offSeconds), SEAM_SECONDS, 0);

        expect({
            commands: batch.commands,
            held: batch.admissions[0]?.heldEventIndicesAfter,
        }).toEqual({ commands: expectedClears, held: expectedHeld });
    });
});

describe('loopMidiWindowBatch entry chase (#7685)', () => {
    const SUSTAIN = { time: 0.5, channel: 0, message: { kind: 'control-change', controller: 64, value: 127 } } as const;
    const BEND = { time: 0.5, channel: 3, message: { kind: 'pitch-bend', value: 9000 } } as const;

    function passChasing(): LiveMidiWriterPass {
        const pass = passHolding(0.4, 0.6);
        const [slot] = pass.targets;
        if (!slot) {
            throw new Error('the fixture holds one target');
        }
        slot.entryChase = [SUSTAIN, BEND];
        return pass;
    }

    it('sends the chase after the target’s schedule-midi on the opening batch, in order', () => {
        const batch = loopMidiWindowBatch(passChasing(), 0.5, 0, true);

        expect(batch.commands.map((command) => command.kind)).toEqual([
            'clear-midi',
            'schedule-midi',
            'chase-midi-channel',
            'chase-midi-channel',
        ]);
        expect(batch.commands.filter((command) => command.kind === 'chase-midi-channel')).toEqual([
            { kind: 'chase-midi-channel', target: TARGET, channel: 0, message: SUSTAIN.message },
            { kind: 'chase-midi-channel', target: TARGET, channel: 3, message: BEND.message },
        ]);
    });

    it('sends no chase on a pump batch, which continues a playhead that already holds the state', () => {
        const batch = loopMidiWindowBatch(passChasing(), 0.5, 0);

        expect(batch.commands.filter((command) => command.kind === 'chase-midi-channel')).toEqual([]);
    });
});
