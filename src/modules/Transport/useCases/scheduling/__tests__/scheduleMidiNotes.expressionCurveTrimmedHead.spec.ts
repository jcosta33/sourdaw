import '../../../__tests__/scheduleMidiNotesMocks';

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { midiStore } from '#/modules/MIDI/stores';
import { projectClipMidiEvents } from '#/modules/MIDI/useCases';

import {
    appliedExpression,
    fermenterStripWithControls,
    frameAt,
    scheduleFermenterNotes,
} from '../../../__tests__/scheduleMidiNotesExpressionHelpers';
import {
    midiClip,
    midiTrack,
    realMidiUseCases,
    resetScheduleMidiNotesMocks,
} from '../../../__tests__/scheduleMidiNotesHarness';
import { defaultTransportState } from '../../../models/TransportState';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

describe('scheduleMidiNotes', () => {
    beforeEach(resetScheduleMidiNotesMocks);

    // audit MD-2 — a recorded MPE note must sound its captured expression on
    // playback, through the same surface the live Web MIDI handlers use.
    describe('MPE per-note expression on scheduled playback', () => {
        describe('recorded expression curves', () => {
            describe('from the note’s own start when a cut took its head off', () => {
                beforeEach(() => {
                    vi.mocked(projectClipMidiEvents).mockImplementation(realMidiUseCases.projectClipMidiEvents);
                });

                it('measures offsets from the uncut start of a note held past a trimmed clip head', async () => {
                    fermenterStripWithControls();
                    // The clip's head is one beat into a note held for four, with pressure points at offsets 0.5 and 2.
                    scheduleFermenterNotes(
                        [
                            {
                                id: 'n0',
                                pitch: 64,
                                startBeat: 1,
                                duration: 4,
                                velocity: 100,
                                pressure: 10,
                                expression: {
                                    pressure: [
                                        { offsetBeats: 0.5, value: 40 },
                                        { offsetBeats: 2, value: 90 },
                                    ],
                                },
                            },
                        ],
                        { startBeat: 0, endBeat: 8, midiOffsetBeats: 2 }
                    );

                    await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

                    // The note began at beat -1 of the clip, so the point at 0.5 passed before the head and is the
                    // note-on's own value, and the point at 2 sounds one beat in.
                    expect(
                        appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                    ).toEqual([
                        [frameAt(0), 40],
                        [frameAt(0.5), 90],
                    ]);
                });

                it('starts a note held past a trimmed clip head on the last point the cut passed', async () => {
                    fermenterStripWithControls();
                    // Two points, at offsets 0.25 and 0.5, lie behind the head, which is one beat into the note.
                    scheduleFermenterNotes(
                        [
                            {
                                id: 'n0',
                                pitch: 64,
                                startBeat: 1,
                                duration: 4,
                                velocity: 100,
                                pressure: 10,
                                expression: {
                                    pressure: [
                                        { offsetBeats: 0.25, value: 40 },
                                        { offsetBeats: 0.5, value: 60 },
                                        { offsetBeats: 2, value: 90 },
                                    ],
                                },
                            },
                        ],
                        { startBeat: 0, endBeat: 8, midiOffsetBeats: 2 }
                    );

                    await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

                    expect(
                        appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                    ).toEqual([
                        [frameAt(0), 60],
                        [frameAt(0.5), 90],
                    ]);
                });

                // The export's case for the same track (scheduleTrackClips.spec.ts, "measures offsets from the uncut start
                // of a note a Yeast track plays past a trimmed clip head"): Yeast sees the note from the clip's head, and
                // the curve is still measured from where the note began.
                it('measures the curve of a Yeast note held past a trimmed clip head from the uncut start', async () => {
                    fermenterStripWithControls();
                    const track = midiTrack({
                        clips: [midiClip({ startBeat: 0, endBeat: 8, midiOffsetBeats: 2 })],
                        devices: [
                            { id: 'y', type: 'yeast' },
                            { id: 'device-1', type: 'fermenter' },
                        ],
                    });
                    (trackStore as { value: unknown }).value = { tracks: [track] };
                    (midiStore as { value: unknown }).value = {
                        notesByClipId: {
                            'clip-1': [
                                {
                                    id: 'n0',
                                    pitch: 64,
                                    startBeat: 1,
                                    duration: 4,
                                    velocity: 100,
                                    pressure: 10,
                                    expression: {
                                        pressure: [
                                            { offsetBeats: 0.5, value: 40 },
                                            { offsetBeats: 2, value: 90 },
                                        ],
                                    },
                                },
                            ],
                        },
                    };

                    await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

                    expect(
                        appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                    ).toEqual([
                        [frameAt(0), 40],
                        [frameAt(0.5), 90],
                    ]);
                });

                it('measures a Yeast note’s curve from the uncut start whatever length the clip head cut off', async () => {
                    fermenterStripWithControls();
                    // The head is a beat and a half into a note held for four, so its point at 2 sounds half a beat in.
                    const track = midiTrack({
                        clips: [midiClip({ startBeat: 0, endBeat: 8, midiOffsetBeats: 2.5 })],
                        devices: [
                            { id: 'y', type: 'yeast' },
                            { id: 'device-1', type: 'fermenter' },
                        ],
                    });
                    (trackStore as { value: unknown }).value = { tracks: [track] };
                    (midiStore as { value: unknown }).value = {
                        notesByClipId: {
                            'clip-1': [
                                {
                                    id: 'n0',
                                    pitch: 64,
                                    startBeat: 1,
                                    duration: 4,
                                    velocity: 100,
                                    pressure: 10,
                                    expression: {
                                        pressure: [
                                            { offsetBeats: 0.5, value: 40 },
                                            { offsetBeats: 2, value: 90 },
                                        ],
                                    },
                                },
                            ],
                        },
                    };

                    await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

                    expect(
                        appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                    ).toEqual([
                        [frameAt(0), 40],
                        [frameAt(0.25), 90],
                    ]);
                });

                // The export's case for the same track (scheduleTrackClips.spec.ts, "measures the tail of a note a Yeast
                // track plays across a clip loop from the note's own start").
                it('measures the tail of a Yeast note that wraps a clip loop from the note’s own start', async () => {
                    fermenterStripWithControls();
                    const track = midiTrack({
                        clips: [midiClip({ startBeat: 0, endBeat: 4, loopEnabled: true, loopLength: 4 })],
                        devices: [
                            { id: 'y', type: 'yeast' },
                            { id: 'device-1', type: 'fermenter' },
                        ],
                    });
                    (trackStore as { value: unknown }).value = { tracks: [track] };
                    (midiStore as { value: unknown }).value = {
                        notesByClipId: {
                            'clip-1': [
                                {
                                    id: 'n0',
                                    pitch: 64,
                                    startBeat: 3,
                                    duration: 3,
                                    velocity: 100,
                                    pressure: 10,
                                    expression: {
                                        pressure: [
                                            { offsetBeats: 0.5, value: 40 },
                                            { offsetBeats: 1.5, value: 90 },
                                        ],
                                    },
                                },
                            ],
                        },
                    };

                    await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                    expect(
                        appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                    ).toEqual([
                        [frameAt(0), 40],
                        [frameAt(0.25), 90],
                        [frameAt(1.5), 10],
                        [frameAt(1.75), 40],
                    ]);
                });

                it('plays a Yeast note a clip offset wrapped to the loop end in full, its curve from its own start', async () => {
                    fermenterStripWithControls();
                    // The offset puts the note before the clip's head, and the loop wraps it to the pass end: the
                    // wrapped note plays its whole length from the wrapped start, ending on the pass end, so no head
                    // of it was cut.
                    const track = midiTrack({
                        clips: [
                            midiClip({
                                startBeat: 0,
                                endBeat: 4,
                                loopEnabled: true,
                                loopLength: 4,
                                midiOffsetBeats: 1,
                            }),
                        ],
                        devices: [
                            { id: 'y', type: 'yeast' },
                            { id: 'device-1', type: 'fermenter' },
                        ],
                    });
                    (trackStore as { value: unknown }).value = { tracks: [track] };
                    (midiStore as { value: unknown }).value = {
                        notesByClipId: {
                            'clip-1': [
                                {
                                    id: 'n0',
                                    pitch: 64,
                                    startBeat: 0.5,
                                    duration: 0.5,
                                    velocity: 100,
                                    pressure: 10,
                                    expression: { pressure: [{ offsetBeats: 0.25, value: 40 }] },
                                },
                            ],
                        },
                    };

                    await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                    expect(
                        appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                    ).toEqual([
                        [frameAt(1.75), 10],
                        [frameAt(1.875), 40],
                    ]);
                });

                it('measures the tail of a note that wraps a clip loop from the note’s own start', async () => {
                    const { noteOn } = fermenterStripWithControls();
                    // A loop of 4 beats: the note starts at beat 3 and lasts 3, so it wraps one beat in.
                    scheduleFermenterNotes(
                        [
                            {
                                id: 'n0',
                                pitch: 64,
                                startBeat: 3,
                                duration: 3,
                                velocity: 100,
                                pressure: 10,
                                expression: {
                                    pressure: [
                                        { offsetBeats: 0.5, value: 40 },
                                        { offsetBeats: 1.5, value: 90 },
                                    ],
                                },
                            },
                        ],
                        { startBeat: 0, endBeat: 4, loopEnabled: true, loopLength: 4 }
                    );

                    await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                    // The tail opens the pass at beat 0 for two beats, one beat into the note: the point at 0.5
                    // passed, and the one at 1.5 sounds half a beat into the tail. The head at beat 3 sounds its
                    // own point at 3.5.
                    const starts = noteOn.mock.calls.map((call) => call[2]);
                    expect(starts).toEqual([frameAt(0), frameAt(1.5)]);
                    expect(
                        appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                    ).toEqual([
                        [frameAt(0), 40],
                        [frameAt(0.25), 90],
                        [frameAt(1.5), 10],
                        [frameAt(1.75), 40],
                    ]);
                });
            });
        });
    });
});
