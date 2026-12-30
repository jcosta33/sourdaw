import '../../../__tests__/scheduleMidiNotesMocks';

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { getCurrentTime } from '#/modules/AudioEngine/useCases';
import { midiStore } from '#/modules/MIDI/stores';

import {
    BEAT_FRAMES,
    loadTrack,
    storedController,
    stripWith,
    useRealProjections,
} from '../../../__tests__/scheduleMidiNotesControllerHelpers';
import {
    engineStub,
    midiClip,
    midiTrack,
    resetScheduleMidiNotesMocks,
} from '../../../__tests__/scheduleMidiNotesHarness';
import { defaultTransportState } from '../../../models/TransportState';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

describe('scheduleMidiNotes', () => {
    beforeEach(resetScheduleMidiNotesMocks);

    // At 120 BPM and 48 kHz a beat is 24 000 frames, and the clock stands at
    // zero, so a stored move at beat N is posted at frame N * 24 000.
    describe('stored clip controllers', () => {
        // One law, whichever window a note started in: at a frame the instrument
        // receives releases, then controllers, then note-ons. Every case below
        // reads the order of the posts as the instrument saw them.
        describe('order of events sharing a frame', () => {
            function postedAt(posted: string[], frame: number): string[] {
                return posted.filter((entry) => entry.endsWith(`@${String(frame)}`));
            }

            function recordingGrandBoule(posted: string[]) {
                return {
                    ready: true,
                    noteOn: vi.fn((note: number, _velocity: number, frame?: number) => {
                        posted.push(`on ${note} @${String(frame)}`);
                    }),
                    noteOff: vi.fn((note: number, frame?: number) => {
                        posted.push(`off ${note} @${String(frame)}`);
                    }),
                    noteExpression: vi.fn(),
                    setSustain: vi.fn((position: number, frame?: number) => {
                        posted.push(`sustain ${position} @${String(frame)}`);
                    }),
                    setSostenuto: vi.fn(),
                    setUnaCorda: vi.fn(),
                };
            }

            function recordingLevain(posted: string[]) {
                return {
                    ready: true,
                    noteOn: vi.fn((note: number, _velocity: number, frame?: number) => {
                        posted.push(`on ${note} @${String(frame)}`);
                    }),
                    noteOff: vi.fn((note: number, frame?: number) => {
                        posted.push(`off ${note} @${String(frame)}`);
                    }),
                    noteExpression: vi.fn(),
                    handleCc: vi.fn((cc: number, value: number, frame?: number) => {
                        posted.push(`cc ${cc} ${value} @${String(frame)}`);
                    }),
                };
            }

            function note(id: string, startBeat: number, duration: number) {
                return { id, pitch: 60, startBeat, duration, velocity: 100 };
            }

            it('releases a Grand Boule note before the pedal pressed on the frame it ends, in one window', async () => {
                const posted: string[] = [];
                stripWith({ type: 'grand-boule', deviceId: 'gb-1', grandBouleControls: recordingGrandBoule(posted) });
                loadTrack('grand-boule', 'gb-1', {
                    notesByClipId: { 'clip-1': [note('n1', 1, 1)] },
                    ccByClipId: { 'clip-1': [storedController('down', 64, 127, 2)] },
                });

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(postedAt(posted, 2 * BEAT_FRAMES)).toEqual([
                    `off 60 @${2 * BEAT_FRAMES}`,
                    `sustain 1 @${2 * BEAT_FRAMES}`,
                ]);
            });

            it('posts the same order when the note started in an earlier window than the pedal', async () => {
                const posted: string[] = [];
                stripWith({ type: 'grand-boule', deviceId: 'gb-1', grandBouleControls: recordingGrandBoule(posted) });
                loadTrack('grand-boule', 'gb-1', {
                    notesByClipId: { 'clip-1': [note('n1', 1, 1)] },
                    ccByClipId: { 'clip-1': [storedController('down', 64, 127, 2)] },
                });

                // The audio clock stands where the second window's position does,
                // so the frame a beat maps to is the same in both windows.
                vi.mocked(getCurrentTime).mockReturnValue(0);
                await scheduleMidiNotes(0, 1.5, 0, new Set<string>(), [], defaultTransportState, 120);
                vi.mocked(getCurrentTime).mockReturnValue(0.75);
                await scheduleMidiNotes(1.5, 4, 1.5, new Set<string>(), [], defaultTransportState, 120);

                expect(postedAt(posted, 2 * BEAT_FRAMES)).toEqual([
                    `off 60 @${2 * BEAT_FRAMES}`,
                    `sustain 1 @${2 * BEAT_FRAMES}`,
                ]);
            });

            it('posts a pedal pressed with a chord before the chord, so the chord is caught', async () => {
                const posted: string[] = [];
                stripWith({ type: 'grand-boule', deviceId: 'gb-1', grandBouleControls: recordingGrandBoule(posted) });
                loadTrack('grand-boule', 'gb-1', {
                    notesByClipId: { 'clip-1': [note('n1', 1, 0.5)] },
                    ccByClipId: { 'clip-1': [storedController('down', 64, 127, 1)] },
                });

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(postedAt(posted, BEAT_FRAMES)).toEqual([`sustain 1 @${BEAT_FRAMES}`, `on 60 @${BEAT_FRAMES}`]);
            });

            it('orders Levain the same way: release, then controller, then note-on', async () => {
                const posted: string[] = [];
                stripWith({ type: 'levain', deviceId: 'levain-1', levainControls: recordingLevain(posted) });
                loadTrack('levain', 'levain-1', {
                    notesByClipId: { 'clip-1': [note('n1', 1, 1), { ...note('n2', 2, 1), pitch: 64 }] },
                    ccByClipId: {
                        'clip-1': [storedController('mid', 64, 100, 1), storedController('down', 64, 127, 2)],
                    },
                });

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(postedAt(posted, BEAT_FRAMES)).toEqual([`cc 64 100 @${BEAT_FRAMES}`, `on 60 @${BEAT_FRAMES}`]);
                expect(postedAt(posted, 2 * BEAT_FRAMES)).toEqual([
                    `off 60 @${2 * BEAT_FRAMES}`,
                    `cc 64 127 @${2 * BEAT_FRAMES}`,
                    `on 64 @${2 * BEAT_FRAMES}`,
                ]);
            });

            it('does not play a note of no length, as the export does not', async () => {
                const posted: string[] = [];
                stripWith({ type: 'grand-boule', deviceId: 'gb-1', grandBouleControls: recordingGrandBoule(posted) });
                loadTrack('grand-boule', 'gb-1', {
                    notesByClipId: { 'clip-1': [note('n1', 1, 0)] },
                    ccByClipId: { 'clip-1': [storedController('down', 64, 127, 1)] },
                });

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(posted).toEqual([`sustain 1 @${BEAT_FRAMES}`]);
            });

            it.each([
                ['zero-length note first', [note('empty', 1, 0), note('held', 1, 1)]],
                ['zero-length note last', [note('held', 1, 1), note('empty', 1, 0)]],
            ])('holds a same-pitch note struck on the frame a zero-length one sits on (%s)', async (_order, notes) => {
                const posted: string[] = [];
                stripWith({
                    type: 'grand-boule',
                    deviceId: 'gb-1',
                    grandBouleControls: recordingGrandBoule(posted),
                });
                loadTrack('grand-boule', 'gb-1', { notesByClipId: { 'clip-1': notes }, ccByClipId: {} });

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                // The held note is struck and released once, a beat apart: no release
                // at the strike frame cuts it.
                expect(posted).toEqual([`on 60 @${BEAT_FRAMES}`, `off 60 @${2 * BEAT_FRAMES}`]);
            });

            it('sounds every pass-head note of a looped clip for its full length, whatever sliver the pass wrap leaves', async () => {
                // Loop length 1 with a note that ends exactly at the pass end and one that
                // starts exactly at the head: the head note must not be cut by a release
                // the pass wrap re-anchors onto its own start frame.
                const posted: string[] = [];
                useRealProjections();
                stripWith({ type: 'grand-boule', deviceId: 'gb-1', grandBouleControls: recordingGrandBoule(posted) });
                const track = midiTrack({
                    clips: [midiClip({ endBeat: 4, loopEnabled: true, loopLength: 1 })],
                    devices: [{ id: 'gb-1', type: 'grand-boule' }],
                });
                (trackStore as { value: unknown }).value = { tracks: [track] };
                (midiStore as { value: unknown }).value = {
                    notesByClipId: { 'clip-1': [note('tail', 2 / 3, 1 / 3), note('head', 0, 1 / 3)] },
                    ccByClipId: {},
                };

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                const third = BEAT_FRAMES / 3;
                for (const head of [0, 1, 2, 3].map((beat) => beat * BEAT_FRAMES)) {
                    expect(postedAt(posted, head + third)).toContain(`off 60 @${head + third}`);
                    expect(postedAt(posted, head)).toContain(`on 60 @${head}`);
                    expect(postedAt(posted, head).indexOf(`on 60 @${head}`)).toBe(postedAt(posted, head).length - 1);
                }
            });

            it('releases the last note of a looped pass before the pedal its next pass opens with', async () => {
                // The clip loops every 2 beats and its lane presses sustain at each
                // pass head; the note started in the first pass is clipped to end
                // exactly where the second pass, and its pedal, begin.
                const posted: string[] = [];
                useRealProjections();
                stripWith({ type: 'grand-boule', deviceId: 'gb-1', grandBouleControls: recordingGrandBoule(posted) });
                const track = midiTrack({
                    clips: [midiClip({ endBeat: 4, loopEnabled: true, loopLength: 2 })],
                    devices: [{ id: 'gb-1', type: 'grand-boule' }],
                });
                (trackStore as { value: unknown }).value = { tracks: [track] };
                (midiStore as { value: unknown }).value = {
                    notesByClipId: { 'clip-1': [note('n1', 1, 1.5)] },
                    ccByClipId: { 'clip-1': [storedController('down', 64, 127, 0)] },
                };

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                // The projection re-anchors the clipped tail to the pass head, so
                // the head holds the release, the pedal, then the tail's note-on.
                expect(postedAt(posted, 2 * BEAT_FRAMES)).toEqual([
                    `off 60 @${2 * BEAT_FRAMES}`,
                    `sustain 1 @${2 * BEAT_FRAMES}`,
                    `on 60 @${2 * BEAT_FRAMES}`,
                ]);
            });

            it('releases the last note of one clip before the carry its successor on the track opens with', async () => {
                // The successor sits first in the track's clip list: the order
                // must come from the frame, not from which clip is scheduled first.
                const posted: string[] = [];
                stripWith({ type: 'grand-boule', deviceId: 'gb-1', grandBouleControls: recordingGrandBoule(posted) });
                const track = midiTrack({
                    clips: [
                        midiClip({ id: 'clip-b', startBeat: 2, endBeat: 4 }),
                        midiClip({ id: 'clip-a', endBeat: 2 }),
                    ],
                    devices: [{ id: 'gb-1', type: 'grand-boule' }],
                });
                (trackStore as { value: unknown }).value = { tracks: [track] };
                (midiStore as { value: unknown }).value = {
                    notesByClipId: { 'clip-a': [note('n1', 1, 1)], 'clip-b': [] },
                    ccByClipId: { 'clip-b': [storedController('down', 64, 127, 0)] },
                };

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(postedAt(posted, 2 * BEAT_FRAMES)).toEqual([
                    `off 60 @${2 * BEAT_FRAMES}`,
                    `sustain 1 @${2 * BEAT_FRAMES}`,
                ]);
            });

            describe('with a sustain lift stored on the closing line of a clip', () => {
                // Clip A sounds a note under the pedal and lifts it on its own end; clip B follows it.
                function loadAbuttingClips(
                    trackClips: ReturnType<typeof midiClip>[],
                    clipBRows: unknown[],
                    clipARows: unknown[] = [storedController('down', 64, 127, 0), storedController('lift', 64, 0, 2)]
                ) {
                    const track = midiTrack({ clips: trackClips, devices: [{ id: 'gb-1', type: 'grand-boule' }] });
                    (trackStore as { value: unknown }).value = { tracks: [track] };
                    (midiStore as { value: unknown }).value = {
                        notesByClipId: { 'clip-a': [note('a', 1, 1)], 'clip-b': [note('b', 0, 1)] },
                        ccByClipId: { 'clip-a': clipARows, 'clip-b': clipBRows },
                    };
                }
                const clipA = () => midiClip({ id: 'clip-a', endBeat: 2 });
                const clipB = () => midiClip({ id: 'clip-b', startBeat: 2, endBeat: 4 });

                it('lifts the pedal on the clip end, after the release there and before the next clip strikes', async () => {
                    const posted: string[] = [];
                    useRealProjections();
                    stripWith({
                        type: 'grand-boule',
                        deviceId: 'gb-1',
                        grandBouleControls: recordingGrandBoule(posted),
                    });
                    loadAbuttingClips([clipA(), clipB()], []);

                    await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                    expect(postedAt(posted, 2 * BEAT_FRAMES)).toEqual([
                        `off 60 @${2 * BEAT_FRAMES}`,
                        `sustain 0 @${2 * BEAT_FRAMES}`,
                        `on 60 @${2 * BEAT_FRAMES}`,
                    ]);
                });

                it('posts the lift once, from the window that closes on the clip end', async () => {
                    const posted: string[] = [];
                    useRealProjections();
                    stripWith({
                        type: 'grand-boule',
                        deviceId: 'gb-1',
                        grandBouleControls: recordingGrandBoule(posted),
                    });
                    loadAbuttingClips([clipA(), clipB()], []);

                    vi.mocked(getCurrentTime).mockReturnValue(0);
                    await scheduleMidiNotes(0, 2, 0, new Set<string>(), [], defaultTransportState, 120);
                    const fromClosingWindow = posted.filter((entry) => entry.startsWith('sustain 0'));
                    vi.mocked(getCurrentTime).mockReturnValue(1);
                    await scheduleMidiNotes(2, 4, 2, new Set<string>(), [], defaultTransportState, 120);

                    expect(fromClosingWindow).toEqual([`sustain 0 @${2 * BEAT_FRAMES}`]);
                    expect(posted.filter((entry) => entry.startsWith('sustain 0'))).toEqual([
                        `sustain 0 @${2 * BEAT_FRAMES}`,
                    ]);
                });

                it.each([
                    ['the ending clip listed first', true],
                    ['the starting clip listed first', false],
                ])('lets the next clip pedal press on that frame have the last word (%s)', async (_order, aFirst) => {
                    const posted: string[] = [];
                    useRealProjections();
                    stripWith({
                        type: 'grand-boule',
                        deviceId: 'gb-1',
                        grandBouleControls: recordingGrandBoule(posted),
                    });
                    loadAbuttingClips(aFirst ? [clipA(), clipB()] : [clipB(), clipA()], [
                        storedController('press', 64, 127, 0),
                    ]);

                    await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                    expect(postedAt(posted, 2 * BEAT_FRAMES)).toEqual([
                        `off 60 @${2 * BEAT_FRAMES}`,
                        `sustain 0 @${2 * BEAT_FRAMES}`,
                        `sustain 1 @${2 * BEAT_FRAMES}`,
                        `on 60 @${2 * BEAT_FRAMES}`,
                    ]);
                });

                // Clip A presses a rounding step before its end and lifts on its closing line: both
                // land on one frame, and the export writes them in beat order, so the pedal ends up.
                const pressThenClosingLift = [
                    storedController('press', 64, 127, 2 - 1e-6),
                    storedController('lift', 64, 0, 2),
                ];

                it('keeps the clip own press a step before its closing-line lift ahead of it, so the pedal ends up', async () => {
                    const posted: string[] = [];
                    useRealProjections();
                    stripWith({
                        type: 'grand-boule',
                        deviceId: 'gb-1',
                        grandBouleControls: recordingGrandBoule(posted),
                    });
                    loadAbuttingClips([clipA(), clipB()], [], pressThenClosingLift);

                    await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                    expect(postedAt(posted, 2 * BEAT_FRAMES).filter((entry) => entry.startsWith('sustain'))).toEqual([
                        `sustain 1 @${2 * BEAT_FRAMES}`,
                        `sustain 0 @${2 * BEAT_FRAMES}`,
                    ]);
                });

                it.each([
                    ['the ending clip listed first', true],
                    ['the starting clip listed first', false],
                ])(
                    'still lets the next clip press on that frame have the last word over both (%s)',
                    async (_order, aFirst) => {
                        const posted: string[] = [];
                        useRealProjections();
                        stripWith({
                            type: 'grand-boule',
                            deviceId: 'gb-1',
                            grandBouleControls: recordingGrandBoule(posted),
                        });
                        loadAbuttingClips(
                            aFirst ? [clipA(), clipB()] : [clipB(), clipA()],
                            [storedController('head-press', 64, 127, 0)],
                            pressThenClosingLift
                        );

                        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                        expect(
                            postedAt(posted, 2 * BEAT_FRAMES).filter((entry) => entry.startsWith('sustain'))
                        ).toEqual([
                            `sustain 1 @${2 * BEAT_FRAMES}`,
                            `sustain 0 @${2 * BEAT_FRAMES}`,
                            `sustain 1 @${2 * BEAT_FRAMES}`,
                        ]);
                    }
                );

                it('plays no press stored on the closing line of a comp-cut take with no pedal rows after it', async () => {
                    const posted: string[] = [];
                    useRealProjections();
                    stripWith({
                        type: 'grand-boule',
                        deviceId: 'gb-1',
                        grandBouleControls: recordingGrandBoule(posted),
                    });
                    loadAbuttingClips(
                        [clipA(), clipB()],
                        [],
                        [
                            storedController('down', 64, 127, 0),
                            storedController('lift', 64, 0, 1.5),
                            storedController('re-press', 64, 127, 2),
                        ]
                    );

                    await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                    expect(posted.filter((entry) => entry.startsWith('sustain'))).toEqual([
                        'sustain 1 @0',
                        `sustain 0 @${1.5 * BEAT_FRAMES}`,
                    ]);
                });

                it('drops a partial sustain stored on the closing line, leaving the pedal at the boundary to the next clip', async () => {
                    const posted: string[] = [];
                    useRealProjections();
                    stripWith({
                        type: 'grand-boule',
                        deviceId: 'gb-1',
                        grandBouleControls: recordingGrandBoule(posted),
                    });
                    // Sustain is a continuous position, so a half-pedal row on the closing line is
                    // no lift: the boundary posts nothing for it, and clip B's own press decides.
                    loadAbuttingClips(
                        [clipA(), clipB()],
                        [storedController('press', 64, 127, 0)],
                        [storedController('down', 64, 127, 0), storedController('half', 64, 63, 2)]
                    );

                    await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                    expect(postedAt(posted, 2 * BEAT_FRAMES)).toEqual([
                        `off 60 @${2 * BEAT_FRAMES}`,
                        `sustain 1 @${2 * BEAT_FRAMES}`,
                        `on 60 @${2 * BEAT_FRAMES}`,
                    ]);
                    expect(posted.filter((entry) => entry.startsWith('sustain'))).toEqual([
                        'sustain 1 @0',
                        `sustain 1 @${2 * BEAT_FRAMES}`,
                    ]);
                });
            });

            it('lands a release and a controller on one beat on one frame at a fractional samples-per-beat tempo', async () => {
                // 113 BPM at 44.1 kHz is 23 415.9 samples per beat. With the clock
                // standing half a sample off the grid, placing the release as the
                // start frame plus a length rounds one frame away from placing the
                // controller at its beat.
                const posted: string[] = [];
                engineStub.sampleRate = 44_100;
                vi.mocked(getCurrentTime).mockReturnValue(26.5 / 44_100);
                stripWith({ type: 'grand-boule', deviceId: 'gb-1', grandBouleControls: recordingGrandBoule(posted) });
                loadTrack('grand-boule', 'gb-1', {
                    notesByClipId: { 'clip-1': [note('n1', 1, 1)] },
                    ccByClipId: { 'clip-1': [storedController('down', 64, 127, 2)] },
                });

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], { ...defaultTransportState, tempo: 113 }, 113);

                const releaseFrame = posted.find((entry) => entry.startsWith('off'))?.split('@')[1];
                const pedalFrame = posted.find((entry) => entry.startsWith('sustain'))?.split('@')[1];
                expect(releaseFrame).toBeDefined();
                expect(releaseFrame).toBe(pedalFrame);
                expect(posted.map((entry) => entry.split(' @')[0])).toEqual(['on 60', 'off 60', 'sustain 1']);
            });
        });
    });
});
