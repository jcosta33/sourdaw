import { describe, expect, it } from 'vitest';

import { type MidiCC, type MidiNote, type MidiPitchBend } from '../../../models/MidiNote';
import { projectMidiClipWindow } from '../../../services/projectMidiClipWindow';

function controller(id: string, beat: number, value: number): MidiCC {
    return { id, controller: 64, value, beat, channel: 0 };
}

function bend(id: string, beat: number, value: number): MidiPitchBend {
    return { id, value, beat, channel: 0 };
}

describe('projectMidiClipWindow controller rows at the window end', () => {
    // The span of a clip from 2/3 to 2/3 + 4/3 is 4/3 and an ulp, so the window
    // end sits an ulp past the closing line a row is stored on.
    const length = 4 / 3;
    const clipStart = 2 / 3;
    const span = clipStart + length - clipStart;
    const window = { beatOffset: clipStart, timelineStartBeat: clipStart, visibleStartBeat: 0, visibleEndBeat: span };

    it('starts from a span that overshoots the closing line, which the cases below pin', () => {
        expect(span).toBeGreaterThan(length);
    });

    it('leaves a controller row and a pitch bend row on the closing line out of the window', () => {
        const projected = projectMidiClipWindow({
            notes: [],
            controlChanges: [controller('head', 0, 127), controller('closing', length, 0)],
            pitchBends: [bend('head', 0, 100), bend('closing', length, 0)],
            window,
        });

        expect(projected.controlChanges.map((row) => row.id)).toEqual(['head']);
        expect(projected.pitchBends.map((row) => row.id)).toEqual(['head']);
    });

    it('plays a controller row on the closing line where the window says its closing line plays, and drops a bend row there', () => {
        const projected = projectMidiClipWindow({
            notes: [],
            controlChanges: [
                controller('head', 0, 127),
                controller('closing', length, 0),
                controller('past', length + 1e-6, 64),
            ],
            pitchBends: [bend('head', 0, 100), bend('closing', length, 0)],
            window: { ...window, closingLineBeat: 2 },
        });

        expect(projected.controlChanges.map((row) => row.id)).toEqual(['head']);
        expect(projected.closingControlChanges.map(({ id, beat }) => [id, beat])).toEqual([['closing', 2]]);
        expect(projected.pitchBends.map((row) => row.id)).toEqual(['head']);
    });

    it('keeps a row that sits just inside the closing line', () => {
        const projected = projectMidiClipWindow({
            notes: [],
            controlChanges: [controller('head', 0, 127), controller('inside', length - 1e-6, 0)],
            pitchBends: [bend('head', 0, 100), bend('inside', length - 1e-6, 0)],
            window,
        });

        expect(projected.controlChanges.map((row) => row.id)).toEqual(['head', 'inside']);
        expect(projected.pitchBends.map((row) => row.id)).toEqual(['head', 'inside']);
    });
});

describe('projectMidiClipWindow registered-parameter rows before the window start', () => {
    const window = { beatOffset: 0, timelineStartBeat: 2, visibleStartBeat: 2, visibleEndBeat: 6 };
    const rows: MidiCC[] = [
        { id: 'rpn-msb', controller: 101, value: 0, beat: 0, channel: 0 },
        { id: 'data', controller: 6, value: 12, beat: 1, channel: 0 },
        { id: 'pedal', controller: 64, value: 127, beat: 1, channel: 0 },
        { id: 'inside', controller: 6, value: 5, beat: 3, channel: 0 },
    ];

    it('carries them by the last value of each lane, as every other controller is, unless the caller declares them', () => {
        const projected = projectMidiClipWindow({ notes: [], controlChanges: rows, pitchBends: [], window });

        expect(projected.controlChanges.map((row) => row.id)).toEqual(['rpn-msb', 'data', 'pedal', 'inside']);
    });

    it('leaves them behind for a caller that declares the state they left, and still carries the other lanes', () => {
        const projected = projectMidiClipWindow({
            notes: [],
            controlChanges: rows,
            pitchBends: [],
            window,
            carriesRegisteredParameterLanes: false,
        });

        expect(projected.controlChanges.map((row) => row.id)).toEqual(['pedal', 'inside']);
    });
});

describe('projectMidiClipWindow rows on a window head that is not a dyadic fraction', () => {
    // Offset 0.2 placed at 0.9: adding the difference, 0.2 + 0.7, gives 0.8999999999999999.
    const window = { beatOffset: 0.9 - 0.2, timelineStartBeat: 0.9, visibleStartBeat: 0.2, visibleEndBeat: 4 };

    function note(id: string, duration: number): MidiNote {
        return { id, pitch: 60, startBeat: 0.2, duration, velocity: 100 };
    }

    it('starts from an offset sum that misses the head, which the case below pins', () => {
        expect(window.visibleStartBeat + window.beatOffset).not.toBe(window.timelineStartBeat);
    });

    it('places a controller, a note and a zero-length note on the head on exactly the head', () => {
        const projected = projectMidiClipWindow({
            notes: [note('note', 1), note('point', 0)],
            controlChanges: [controller('pedal', 0.2, 127)],
            pitchBends: [],
            window,
        });

        expect(projected.controlChanges.map((row) => [row.id, row.beat])).toEqual([['pedal', 0.9]]);
        expect(projected.notes.map((row) => [row.id, row.startBeat])).toEqual([
            ['note', 0.9],
            ['point', 0.9],
        ]);
    });
});

describe('projectMidiClipWindow in a window that does not move its content', () => {
    const gapStart = 0.03;
    const storedBeat = 0.29;
    const window = { beatOffset: 0, timelineStartBeat: gapStart, visibleStartBeat: gapStart, visibleEndBeat: 4 };

    it('starts from a stored beat that the shift arithmetic would move', () => {
        expect(gapStart + (storedBeat - gapStart)).not.toBe(storedBeat);
    });

    it('returns a note and a controller at their stored beats exactly', () => {
        const note: MidiNote = { id: 'n', pitch: 60, startBeat: storedBeat, duration: 1, velocity: 90 };
        const projected = projectMidiClipWindow({
            notes: [note],
            controlChanges: [controller('cc', storedBeat, 64)],
            pitchBends: [],
            window,
        });

        expect(projected.notes[0]?.startBeat).toBe(storedBeat);
        expect(projected.controlChanges[0]?.beat).toBe(storedBeat);
    });
});
