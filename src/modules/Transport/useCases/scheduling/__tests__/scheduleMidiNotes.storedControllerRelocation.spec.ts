import '../../../__tests__/scheduleMidiNotesMocks';

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { projectClipControllerEvents, projectClipControllerRestore } from '#/modules/MIDI/useCases';

import { storedController, stripWith } from '../../../__tests__/scheduleMidiNotesControllerHelpers';
import {
    midiClip,
    midiTrack,
    realMidiUseCases,
    resetScheduleMidiNotesMocks,
} from '../../../__tests__/scheduleMidiNotesHarness';
import { defaultTransportState } from '../../../models/TransportState';
import { noteStoredControllerPost } from '../../../services/storedControllerEngagement';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

describe('scheduleMidiNotes', () => {
    beforeEach(resetScheduleMidiNotesMocks);

    // At 120 BPM and 48 kHz a beat is 24 000 frames, and the clock stands at
    // zero, so a stored move at beat N is posted at frame N * 24 000.
    describe('stored clip controllers', () => {
        // A relocation opens its window at the destination and clock, so the destination is frame 0.
        // The restore reads the same projection the window emits through, so the sustain moves the
        // instrument is told at that frame are exactly the value in force there, once.
        describe('a relocation through the real projections', () => {
            async function relocateTo(
                destination: number,
                lane: ReturnType<typeof storedController>[],
                clip: Record<string, unknown>
            ): Promise<string[]> {
                return relocateTrackTo(destination, [{ lane, clip }]);
            }

            type RelocationOptions = {
                /** The instrument the track routes stored controllers to: the Grand Boule's sustain, or a Levain's raw controller. */
                instrument?: 'grand-boule' | 'levain';
                /** Devices after the instrument in the rack. */
                rackAfterInstrument?: { id: string; type: string }[];
                /** What stored playback already moved on the device, as a relocation finds it. */
                alreadyMoved?: 'sustain' | 'cc11' | 'nothing';
                /** The clips (by index) that have a stored lane but no note list. */
                withoutNoteList?: readonly number[];
            };

            /** A relocation of a track whose clips (each with its stored controller lane) are listed in track order. */
            async function relocateTrackTo(
                destination: number,
                clips: { lane: ReturnType<typeof storedController>[]; clip: Record<string, unknown> }[],
                {
                    instrument = 'grand-boule',
                    rackAfterInstrument = [],
                    alreadyMoved = 'sustain',
                    withoutNoteList = [],
                }: RelocationOptions = {}
            ): Promise<string[]> {
                const posted: string[] = [];
                const deviceId = instrument === 'levain' ? 'lv-1' : 'gb-1';
                vi.mocked(projectClipControllerEvents).mockImplementation(realMidiUseCases.projectClipControllerEvents);
                vi.mocked(projectClipControllerRestore).mockImplementation(
                    realMidiUseCases.projectClipControllerRestore
                );
                if (instrument === 'levain') {
                    stripWith({
                        type: 'levain',
                        deviceId,
                        levainControls: {
                            ready: true,
                            handleCc: vi.fn((cc: number, value: number, frame?: number) => {
                                posted.push(`cc${cc} ${value} @${String(frame)}`);
                            }),
                        },
                    });
                } else {
                    stripWith({
                        type: 'grand-boule',
                        deviceId,
                        grandBouleControls: {
                            ready: true,
                            noteOn: vi.fn(),
                            noteOff: vi.fn(),
                            noteExpression: vi.fn(),
                            setSustain: vi.fn((position: number, frame?: number) => {
                                posted.push(`sustain ${position} @${String(frame)}`);
                            }),
                            setSostenuto: vi.fn(),
                            setUnaCorda: vi.fn(),
                        },
                    });
                }
                if (alreadyMoved === 'sustain') {
                    noteStoredControllerPost({ trackId: 'track-1', deviceId, deviceType: instrument, pedal: 64 });
                } else if (alreadyMoved === 'cc11') {
                    noteStoredControllerPost({ trackId: 'track-1', deviceId, deviceType: instrument, controller: 11 });
                }
                (trackStore as { value: unknown }).value = {
                    tracks: [
                        midiTrack({
                            clips: clips.map(({ clip }, index) => midiClip({ id: `clip-${index + 1}`, ...clip })),
                            devices: [{ id: deviceId, type: instrument }, ...rackAfterInstrument],
                        }),
                    ],
                };
                (midiStore as { value: unknown }).value = {
                    notesByClipId: Object.fromEntries(
                        clips.flatMap((_, index) =>
                            withoutNoteList.includes(index) ? [] : [[`clip-${index + 1}`, []]]
                        )
                    ),
                    ccByClipId: Object.fromEntries(clips.map(({ lane }, index) => [`clip-${index + 1}`, lane])),
                };

                await scheduleMidiNotes(
                    destination,
                    destination + 1,
                    destination,
                    new Set<string>(),
                    [],
                    defaultTransportState,
                    120,
                    undefined,
                    true
                );
                return posted;
            }

            const oneBeatLoopFromThird = { startBeat: 1 / 3, endBeat: 1 / 3 + 8, loopEnabled: true, loopLength: 1 };

            it('sends only the head carry at a pass head of a one-beat loop that starts at 1/3', async () => {
                const posted = await relocateTo(
                    13 / 3,
                    [storedController('down', 64, 127, 0), storedController('up', 64, 0, 0.75)],
                    oneBeatLoopFromThird
                );

                expect(posted.filter((entry) => entry.endsWith('@0'))).toEqual(['sustain 1 @0']);
            });

            it('keeps the pedal the previous pass left down at the head of a pass that carries none', async () => {
                const posted = await relocateTo(13 / 3, [storedController('late', 64, 127, 0.5)], oneBeatLoopFromThird);

                // No row precedes the pass's visible span, so its head carries nothing and the press from
                // the pass before is still in force there, as in continuous playback: no lift; the lane's
                // own press comes half a beat in.
                expect(posted).toEqual(['sustain 1 @0', 'sustain 1 @12000']);
            });

            it('ends on the row at the destination, not the press carried from before it, with a content offset of 1/3', async () => {
                const posted = await relocateTo(
                    8 / 3,
                    [storedController('down', 64, 127, 1), storedController('up', 64, 0, 2)],
                    { startBeat: 1, endBeat: 9, midiOffsetBeats: 1 / 3 }
                );

                expect(posted.filter((entry) => entry.endsWith('@0'))).toEqual(['sustain 0 @0']);
            });

            it('carries the value in force when the next row is a fraction of a beat after the destination', async () => {
                const posted = await relocateTo(
                    2,
                    [storedController('down', 64, 127, 1), storedController('up', 64, 0, 2.0001)],
                    { startBeat: 0, endBeat: 8 }
                );

                expect(posted).toEqual(['sustain 1 @0', 'sustain 0 @2']);
            });

            describe('where a controller is one value across the channels', () => {
                it('leaves the pedal to the row another channel puts on the destination frame', async () => {
                    const posted = await relocateTo(
                        2,
                        [storedController('down', 64, 127, 1), storedController('up', 64, 0, 2, 1)],
                        { startBeat: 0, endBeat: 8 }
                    );

                    expect(posted.at(-1)).toBe('sustain 0 @0');
                    expect(posted).toEqual(['sustain 0 @0']);
                });

                it('ends on the last row of the pedal across the channels', async () => {
                    const posted = await relocateTo(
                        2,
                        [
                            storedController('early', 64, 0, 0.25),
                            storedController('other-channel', 64, 0, 0.5, 1),
                            storedController('down', 64, 127, 1),
                        ],
                        { startBeat: 0, endBeat: 8 }
                    );

                    expect(posted).toEqual(['sustain 1 @0']);
                });
            });

            describe('across the clips of a track', () => {
                const clipA = { startBeat: 0, endBeat: 4 };
                const clipB = { startBeat: 4, endBeat: 8 };

                it('keeps a pedal the earlier clip left down in a later clip that has no row for it', async () => {
                    const posted = await relocateTrackTo(5, [
                        { clip: clipA, lane: [storedController('down', 64, 127, 1)] },
                        { clip: clipB, lane: [storedController('other', 11, 90, 0.5)] },
                    ]);

                    expect(posted).toEqual(['sustain 1 @0']);
                });

                it('takes the later clip row between the earlier clip row and the destination', async () => {
                    const posted = await relocateTrackTo(5, [
                        { clip: clipA, lane: [storedController('down', 64, 127, 1)] },
                        { clip: clipB, lane: [storedController('up', 64, 0, 0.5)] },
                    ]);

                    expect(posted).toEqual(['sustain 0 @0']);
                });

                it('takes the row that is later on the timeline when the clips are listed the other way round', async () => {
                    const posted = await relocateTrackTo(5, [
                        { clip: clipB, lane: [storedController('up', 64, 0, 0.5)] },
                        { clip: clipA, lane: [storedController('down', 64, 127, 1)] },
                    ]);

                    expect(posted).toEqual(['sustain 0 @0']);
                });

                it('plays only the fragment of a clip the comp resolution leaves, as the window does', async () => {
                    // A comp region replaces the clip from 1.5 on, so its lift at 2 is never played.
                    vi.mocked(resolveClipsWithComping).mockImplementation((_trackId, trackClips) =>
                        trackClips.map((clip) => {
                            const endBeat = clip.id === 'clip-1' ? 1.5 : clip.endBeat;
                            return {
                                ...clip,
                                endBeat,
                                regionStartBeat: clip.startBeat,
                                regionEndBeat: endBeat,
                                sourceStartBeat: clip.startBeat,
                            };
                        })
                    );

                    const posted = await relocateTrackTo(5, [
                        { clip: clipA, lane: [storedController('down', 64, 127, 1), storedController('up', 64, 0, 2)] },
                        { clip: clipB, lane: [] },
                    ]);

                    expect(posted).toEqual(['sustain 1 @0']);
                });

                describe('where no clip of the track plays at the destination', () => {
                    it('keeps down a pedal the clip before the gap left down', async () => {
                        const posted = await relocateTrackTo(6, [
                            { clip: clipA, lane: [storedController('down', 64, 127, 1)] },
                        ]);

                        expect(posted).toEqual(['sustain 1 @0']);
                    });

                    it('carries up a pedal the clip before the gap lifted', async () => {
                        const posted = await relocateTrackTo(6, [
                            {
                                clip: clipA,
                                lane: [storedController('down', 64, 127, 1), storedController('up', 64, 0, 2)],
                            },
                        ]);

                        expect(posted).toEqual(['sustain 0 @0']);
                    });

                    it('lifts a touched pedal that no clip before the destination left a value for', async () => {
                        const posted = await relocateTrackTo(6, [
                            { clip: { startBeat: 8, endBeat: 12 }, lane: [storedController('down', 64, 127, 0.5)] },
                        ]);

                        expect(posted).toEqual(['sustain 0 @0']);
                    });
                });

                describe('on the device the window routes stored controllers to', () => {
                    const laterEmptyClip = { clip: { startBeat: 8, endBeat: 12 }, lane: [] };

                    it('carries across a gap on a device stored playback has not posted to, as inside a later clip', async () => {
                        const clips = [{ clip: clipA, lane: [storedController('down', 64, 127, 1)] }, laterEmptyClip];

                        expect(await relocateTrackTo(6, clips, { alreadyMoved: 'nothing' })).toEqual(['sustain 1 @0']);
                        expect(await relocateTrackTo(9, clips, { alreadyMoved: 'nothing' })).toEqual(['sustain 1 @0']);
                    });

                    it('posts the same for a gap and for a clip on a track the window routes no stored controllers on', async () => {
                        const clips = [{ clip: clipA, lane: [storedController('down', 64, 127, 1)] }, laterEmptyClip];
                        const rackAfterInstrument = [{ id: 'yeast-1', type: 'yeast' }];

                        const inGap = await relocateTrackTo(6, clips, { rackAfterInstrument });
                        const inClip = await relocateTrackTo(9, clips, { rackAfterInstrument });

                        // The window never presses a pedal on a Yeast track, so a pedal stored playback moved
                        // there is lifted by the sweep in both, never carried down.
                        expect(inClip).toEqual(['sustain 0 @0']);
                        expect(inGap).toEqual(inClip);
                    });
                });

                describe('on a Levain', () => {
                    const levainClip = { startBeat: 0, endBeat: 8 };
                    const expressionLane = [storedController('mid', 11, 64, 6), storedController('low', 11, 0, 7.5)];

                    it('returns a controller no row is in force for to the instrument default at the destination frame', async () => {
                        const posted = await relocateTrackTo(0, [{ clip: levainClip, lane: expressionLane }], {
                            instrument: 'levain',
                            alreadyMoved: 'cc11',
                        });

                        expect(posted).toEqual(['cc11 127 @0']);
                    });

                    it('keeps the value of a controller a row is in force for', async () => {
                        const posted = await relocateTrackTo(7, [{ clip: levainClip, lane: expressionLane }], {
                            instrument: 'levain',
                            alreadyMoved: 'cc11',
                        });

                        // The value in force at 7, then the lane's own row half a beat in.
                        expect(posted).toEqual(['cc11 64 @0', 'cc11 0 @12000']);
                    });

                    it('leaves a controller stored playback never moved alone', async () => {
                        const posted = await relocateTrackTo(0, [{ clip: levainClip, lane: expressionLane }], {
                            instrument: 'levain',
                            alreadyMoved: 'nothing',
                        });

                        expect(posted).toEqual([]);
                    });
                });

                describe('in the order the window posts the moves', () => {
                    const firstClip = { startBeat: 0, endBeat: 4 };
                    const offsetClip = { startBeat: 0.3, endBeat: 4, midiOffsetBeats: 0.6 };

                    it('ends on the later clip for two moves a rounding step apart in beat', async () => {
                        // The second clip's row is placed at timeline beat 1.9999999999999998, a step before the
                        // first clip's at 2: one sample frame, where the later clip is the last word.
                        const posted = await relocateTrackTo(3, [
                            { clip: firstClip, lane: [storedController('first', 64, 127, 2)] },
                            { clip: offsetClip, lane: [storedController('second', 64, 0, 2.3)] },
                        ]);

                        expect(posted).toEqual(['sustain 0 @0']);
                    });

                    it('ends where the window does when both rows sit on the destination', async () => {
                        const clips = [
                            { clip: firstClip, lane: [storedController('first', 64, 127, 2)] },
                            { clip: firstClip, lane: [storedController('second', 64, 0, 2)] },
                        ];

                        const window = await relocateTrackTo(2, clips);
                        const restore = await relocateTrackTo(3, clips);

                        expect(window).toEqual(['sustain 1 @0', 'sustain 0 @0']);
                        expect(restore).toEqual(['sustain 0 @0']);
                    });

                    it('ends on the clip listed first when the clips are listed the other way round', async () => {
                        const posted = await relocateTrackTo(3, [
                            { clip: firstClip, lane: [storedController('second', 64, 0, 2)] },
                            { clip: firstClip, lane: [storedController('first', 64, 127, 2)] },
                        ]);

                        expect(posted).toEqual(['sustain 1 @0']);
                    });
                });

                it('carries the controllers of a clip that has no note list, as the window plays them', async () => {
                    const posted = await relocateTrackTo(
                        5,
                        [
                            { clip: clipA, lane: [storedController('down', 64, 127, 1)] },
                            { clip: clipB, lane: [] },
                        ],
                        { withoutNoteList: [0] }
                    );

                    expect(posted).toEqual(['sustain 1 @0']);
                });

                it('does not play the controllers of a muted clip', async () => {
                    const posted = await relocateTrackTo(5, [
                        { clip: clipA, lane: [storedController('down', 64, 127, 1)] },
                        { clip: { ...clipA, muted: true }, lane: [storedController('up', 64, 0, 2)] },
                        { clip: clipB, lane: [] },
                    ]);

                    expect(posted).toEqual(['sustain 1 @0']);
                });
            });
        });
    });
});
