import '../../../__tests__/scheduleMidiNotesMocks';

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { midiStore } from '#/modules/MIDI/stores';

import {
    BEAT_FRAMES,
    storedController,
    stripWith,
    useRealProjections,
} from '../../../__tests__/scheduleMidiNotesControllerHelpers';
import { midiClip, midiTrack, resetScheduleMidiNotesMocks } from '../../../__tests__/scheduleMidiNotesHarness';
import { defaultTransportState } from '../../../models/TransportState';
import { disposePlayheadScheduler } from '../../playheadScheduler/disposePlayheadScheduler';
import { releaseStoredControllers } from '../releaseStoredControllers';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

describe('scheduleMidiNotes', () => {
    beforeEach(resetScheduleMidiNotesMocks);

    // At 120 BPM and 48 kHz a beat is 24 000 frames, and the clock stands at
    // zero, so a stored move at beat N is posted at frame N * 24 000.
    describe('stored clip controllers', () => {
        // A mute withholds a track's stored moves without releasing anything, so the window the track
        // schedules again in restores the value in force at its start, as a relocation does. Each window is
        // one beat on an absolute clock, so a beat's frame is its beat times BEAT_FRAMES.
        describe('a track that schedules again after a mute', () => {
            const sustainLane = [storedController('down', 64, 127, 1), storedController('up', 64, 0, 3)];
            const notesOnEveryBeat = Array.from({ length: 8 }, (_, beat) => ({
                id: `n${beat}`,
                pitch: 60,
                startBeat: beat,
                duration: 0.5,
                velocity: 100,
            }));

            function recordGrandBoule(): string[] {
                const posted: string[] = [];
                stripWith({
                    type: 'grand-boule',
                    deviceId: 'gb-1',
                    grandBouleControls: {
                        ready: true,
                        noteOn: vi.fn((note: number, _velocity: number, frame?: number) => {
                            posted.push(`on ${note} @${String(frame)}`);
                        }),
                        noteOff: vi.fn(),
                        noteExpression: vi.fn(),
                        setSustain: vi.fn((position: number, frame?: number) => {
                            posted.push(`sustain ${position} @${String(frame)}`);
                        }),
                        setSostenuto: vi.fn(),
                        setUnaCorda: vi.fn(),
                    },
                });
                return posted;
            }

            /** Replace the track the way the store does, with a fresh clip list, so every per-list cache sees the edit. */
            function loadMutedState(
                { trackMuted = false, clipMuted = false }: { trackMuted?: boolean; clipMuted?: boolean },
                clip: Record<string, unknown> = { startBeat: 0, endBeat: 8 }
            ) {
                (trackStore as { value: unknown }).value = {
                    tracks: [
                        midiTrack({
                            muted: trackMuted,
                            clips: [midiClip({ ...clip, muted: clipMuted })],
                            devices: [{ id: 'gb-1', type: 'grand-boule' }],
                        }),
                    ],
                };
            }

            async function playBeats(fromBeat: number, toBeat: number) {
                for (let beat = fromBeat; beat < toBeat; beat++) {
                    await scheduleMidiNotes(beat, beat + 1, 0, new Set<string>(), [], defaultTransportState, 120);
                }
            }

            beforeEach(() => {
                useRealProjections();
                (midiStore as { value: unknown }).value = {
                    notesByClipId: { 'clip-1': notesOnEveryBeat },
                    ccByClipId: { 'clip-1': sustainLane },
                };
            });

            it('lifts the sustain a track mute kept it from lifting, at the resume frame before its notes', async () => {
                const posted = recordGrandBoule();
                loadMutedState({});
                await playBeats(0, 2);
                loadMutedState({ trackMuted: true });
                await playBeats(2, 4);
                loadMutedState({});
                await playBeats(4, 6);

                expect(posted).toEqual([
                    'on 60 @0',
                    `sustain 1 @${BEAT_FRAMES}`,
                    `on 60 @${BEAT_FRAMES}`,
                    `sustain 0 @${4 * BEAT_FRAMES}`,
                    `on 60 @${4 * BEAT_FRAMES}`,
                    `on 60 @${5 * BEAT_FRAMES}`,
                ]);
            });

            it('presses at the resume frame the sustain a track mute kept it from pressing, with no lift first', async () => {
                (midiStore as { value: unknown }).value = {
                    notesByClipId: { 'clip-1': notesOnEveryBeat },
                    ccByClipId: { 'clip-1': [storedController('down', 64, 127, 1), storedController('up', 64, 0, 6)] },
                };
                const posted = recordGrandBoule();
                loadMutedState({});
                await playBeats(0, 1);
                loadMutedState({ trackMuted: true });
                await playBeats(1, 3);
                loadMutedState({});
                await playBeats(3, 5);

                expect(posted).toEqual([
                    'on 60 @0',
                    `sustain 1 @${3 * BEAT_FRAMES}`,
                    `on 60 @${3 * BEAT_FRAMES}`,
                    `on 60 @${4 * BEAT_FRAMES}`,
                ]);
            });

            it('lifts the sustain a clip mute kept it from lifting, at the resume frame before its notes', async () => {
                const posted = recordGrandBoule();
                loadMutedState({});
                await playBeats(0, 2);
                loadMutedState({ clipMuted: true });
                await playBeats(2, 4);
                loadMutedState({});
                await playBeats(4, 6);

                expect(posted).toEqual([
                    'on 60 @0',
                    `sustain 1 @${BEAT_FRAMES}`,
                    `on 60 @${BEAT_FRAMES}`,
                    `sustain 0 @${4 * BEAT_FRAMES}`,
                    `on 60 @${4 * BEAT_FRAMES}`,
                    `on 60 @${5 * BEAT_FRAMES}`,
                ]);
            });

            it('restores the value in force when the track resumes past the end of its clip', async () => {
                const posted = recordGrandBoule();
                const clipEndingAtFour = { startBeat: 0, endBeat: 4 };
                loadMutedState({}, clipEndingAtFour);
                await playBeats(0, 2);
                loadMutedState({ trackMuted: true }, clipEndingAtFour);
                await playBeats(2, 5);
                loadMutedState({}, clipEndingAtFour);
                await playBeats(5, 7);

                expect(posted).toEqual([
                    'on 60 @0',
                    `sustain 1 @${BEAT_FRAMES}`,
                    `on 60 @${BEAT_FRAMES}`,
                    `sustain 0 @${5 * BEAT_FRAMES}`,
                ]);
            });

            it('posts only the windows own moves when nothing was muted', async () => {
                const posted = recordGrandBoule();
                loadMutedState({});
                await playBeats(0, 6);

                expect(posted).toEqual([
                    'on 60 @0',
                    `sustain 1 @${BEAT_FRAMES}`,
                    `on 60 @${BEAT_FRAMES}`,
                    `on 60 @${2 * BEAT_FRAMES}`,
                    `sustain 0 @${3 * BEAT_FRAMES}`,
                    `on 60 @${3 * BEAT_FRAMES}`,
                    `on 60 @${4 * BEAT_FRAMES}`,
                    `on 60 @${5 * BEAT_FRAMES}`,
                ]);
            });

            describe('beside a sibling clip that stays muted', () => {
                const siblingNotes = notesOnEveryBeat.map((note) => ({ ...note, id: `sibling-${note.id}`, pitch: 72 }));

                /** Track `track-1` with `clip-1` (the sustain lane) and `clip-2` over the same span, each list fresh. */
                function loadWithSibling({ trackMuted, siblingMuted }: { trackMuted: boolean; siblingMuted: boolean }) {
                    (trackStore as { value: unknown }).value = {
                        tracks: [
                            midiTrack({
                                muted: trackMuted,
                                clips: [
                                    midiClip({ id: 'clip-1', startBeat: 0, endBeat: 8 }),
                                    midiClip({ id: 'clip-2', startBeat: 0, endBeat: 8, muted: siblingMuted }),
                                ],
                                devices: [{ id: 'gb-1', type: 'grand-boule' }],
                            }),
                        ],
                    };
                }

                it('lifts at the track-mute resume though a muted sibling with a lane overlaps it', async () => {
                    (midiStore as { value: unknown }).value = {
                        notesByClipId: { 'clip-1': notesOnEveryBeat, 'clip-2': siblingNotes },
                        ccByClipId: { 'clip-1': sustainLane, 'clip-2': [storedController('wheel', 1, 64, 0)] },
                    };
                    const posted = recordGrandBoule();
                    loadWithSibling({ trackMuted: false, siblingMuted: true });
                    await playBeats(0, 2);
                    loadWithSibling({ trackMuted: true, siblingMuted: true });
                    await playBeats(2, 4);
                    loadWithSibling({ trackMuted: false, siblingMuted: true });
                    await playBeats(4, 6);

                    expect(posted).toEqual([
                        'on 60 @0',
                        `sustain 1 @${BEAT_FRAMES}`,
                        `on 60 @${BEAT_FRAMES}`,
                        `sustain 0 @${4 * BEAT_FRAMES}`,
                        `on 60 @${4 * BEAT_FRAMES}`,
                        `on 60 @${5 * BEAT_FRAMES}`,
                    ]);
                });

                it('still chases the sibling when it is unmuted after the track-mute resume', async () => {
                    // The track-mute restore at 4 leaves the muted sibling out; its press at 5 is never played,
                    // so its unmute at 6 owes the press still in force there.
                    (midiStore as { value: unknown }).value = {
                        notesByClipId: { 'clip-1': notesOnEveryBeat, 'clip-2': [] },
                        ccByClipId: { 'clip-1': sustainLane, 'clip-2': [storedController('late', 64, 127, 5)] },
                    };
                    const posted = recordGrandBoule();
                    loadWithSibling({ trackMuted: false, siblingMuted: true });
                    await playBeats(0, 2);
                    loadWithSibling({ trackMuted: true, siblingMuted: true });
                    await playBeats(2, 4);
                    loadWithSibling({ trackMuted: false, siblingMuted: true });
                    await playBeats(4, 6);
                    loadWithSibling({ trackMuted: false, siblingMuted: false });
                    await playBeats(6, 8);

                    expect(posted).toEqual([
                        'on 60 @0',
                        `sustain 1 @${BEAT_FRAMES}`,
                        `on 60 @${BEAT_FRAMES}`,
                        `sustain 0 @${4 * BEAT_FRAMES}`,
                        `on 60 @${4 * BEAT_FRAMES}`,
                        `on 60 @${5 * BEAT_FRAMES}`,
                        `sustain 1 @${6 * BEAT_FRAMES}`,
                        `on 60 @${6 * BEAT_FRAMES}`,
                        `on 60 @${7 * BEAT_FRAMES}`,
                    ]);
                });
            });

            // A clip mute is owed per clip: each recorded clip resumes on its own, whatever other clips stay muted,
            // and only a muted clip whose lane has a row and overlaps the half-open window withholds anything.
            describe('one clip at a time', () => {
                /** Track `track-1` with these clips, `clip-1` first, as a fresh list the way the store replaces it. */
                function loadClips(clips: Record<string, unknown>[]) {
                    (trackStore as { value: unknown }).value = {
                        tracks: [
                            midiTrack({
                                clips: clips.map((clip) => midiClip(clip)),
                                devices: [{ id: 'gb-1', type: 'grand-boule' }],
                            }),
                        ],
                    };
                }

                const laneClip = (muted: boolean) => ({ id: 'clip-1', startBeat: 0, endBeat: 8, muted });
                const ordinaryRun = [
                    'on 60 @0',
                    `sustain 1 @${BEAT_FRAMES}`,
                    `on 60 @${BEAT_FRAMES}`,
                    `on 60 @${2 * BEAT_FRAMES}`,
                    `sustain 0 @${3 * BEAT_FRAMES}`,
                    `on 60 @${3 * BEAT_FRAMES}`,
                    `on 60 @${4 * BEAT_FRAMES}`,
                    `on 60 @${5 * BEAT_FRAMES}`,
                ];

                it('lifts at the unmute of one clip while another clip with a lane stays muted', async () => {
                    (midiStore as { value: unknown }).value = {
                        notesByClipId: { 'clip-1': notesOnEveryBeat, 'clip-2': [] },
                        ccByClipId: { 'clip-1': sustainLane, 'clip-2': [storedController('wheel', 1, 64, 0)] },
                    };
                    const mutedSibling = { id: 'clip-2', startBeat: 0, endBeat: 8, muted: true };
                    const posted = recordGrandBoule();
                    loadClips([laneClip(false), mutedSibling]);
                    await playBeats(0, 2);
                    loadClips([laneClip(true), mutedSibling]);
                    await playBeats(2, 4);
                    loadClips([laneClip(false), mutedSibling]);
                    await playBeats(4, 9);

                    expect(posted).toEqual([
                        'on 60 @0',
                        `sustain 1 @${BEAT_FRAMES}`,
                        `on 60 @${BEAT_FRAMES}`,
                        `sustain 0 @${4 * BEAT_FRAMES}`,
                        `on 60 @${4 * BEAT_FRAMES}`,
                        `on 60 @${5 * BEAT_FRAMES}`,
                        `on 60 @${6 * BEAT_FRAMES}`,
                        `on 60 @${7 * BEAT_FRAMES}`,
                        // The sibling's own mute ends with the clip at 8, and is chased there.
                        `sustain 0 @${8 * BEAT_FRAMES}`,
                    ]);
                });

                it('chases a clip that stays muted until it ends in the first window after its end', async () => {
                    // The muted clip's lift at 2 never plays, so the press clip-1 left is in force at 3.
                    (midiStore as { value: unknown }).value = {
                        notesByClipId: { 'clip-1': notesOnEveryBeat, 'clip-2': [] },
                        ccByClipId: {
                            'clip-1': [storedController('down', 64, 127, 1)],
                            'clip-2': [storedController('up', 64, 0, 2)],
                        },
                    };
                    const posted = recordGrandBoule();
                    loadClips([laneClip(false), { id: 'clip-2', startBeat: 0, endBeat: 3, muted: true }]);
                    await playBeats(0, 5);

                    expect(posted).toEqual([
                        'on 60 @0',
                        `sustain 1 @${BEAT_FRAMES}`,
                        `on 60 @${BEAT_FRAMES}`,
                        `on 60 @${2 * BEAT_FRAMES}`,
                        `sustain 1 @${3 * BEAT_FRAMES}`,
                        `on 60 @${3 * BEAT_FRAMES}`,
                        `on 60 @${4 * BEAT_FRAMES}`,
                    ]);
                });

                it('owes no chase for a muted clip that has notes but no stored lane', async () => {
                    (midiStore as { value: unknown }).value = {
                        notesByClipId: {
                            'clip-1': notesOnEveryBeat,
                            'clip-3': notesOnEveryBeat.map((note) => ({ ...note, id: `muted-${note.id}`, pitch: 72 })),
                        },
                        ccByClipId: { 'clip-1': sustainLane },
                        pitchBendByClipId: {},
                    };
                    const posted = recordGrandBoule();
                    loadClips([laneClip(false), { id: 'clip-3', startBeat: 0, endBeat: 4, muted: true }]);
                    await playBeats(0, 6);

                    expect(posted).toEqual(ordinaryRun);
                });

                it('owes no chase for a muted clip that only abuts the windows it was muted in', async () => {
                    // clip-4 starts at 4 and is unmuted there, so its mute never overlapped the window [3, 4).
                    (midiStore as { value: unknown }).value = {
                        notesByClipId: { 'clip-1': notesOnEveryBeat, 'clip-4': [] },
                        ccByClipId: { 'clip-1': sustainLane, 'clip-4': [storedController('wheel', 1, 64, 0)] },
                    };
                    const laterClip = (muted: boolean) => ({ id: 'clip-4', startBeat: 4, endBeat: 8, muted });
                    const posted = recordGrandBoule();
                    loadClips([laneClip(false), laterClip(true)]);
                    await playBeats(0, 4);
                    loadClips([laneClip(false), laterClip(false)]);
                    await playBeats(4, 6);

                    expect(posted).toEqual(ordinaryRun);
                });
            });

            // Playback restarts at 2 under the held press: a start does not chase, so the new playback posts
            // only its own windows, never a stale resume restore of the press at 2.
            const restartedAtTwo = [
                `on 60 @${2 * BEAT_FRAMES}`,
                `sustain 0 @${3 * BEAT_FRAMES}`,
                `on 60 @${3 * BEAT_FRAMES}`,
            ];

            it.each([
                { mute: 'track', muted: { trackMuted: true } },
                { mute: 'clip', muted: { clipMuted: true } },
            ])('owes nothing to the next playback once a stop ends a $mute mute', async ({ muted }) => {
                const posted = recordGrandBoule();
                loadMutedState({});
                await playBeats(0, 2);
                loadMutedState(muted);
                await playBeats(2, 3);

                releaseStoredControllers();
                loadMutedState({});
                posted.length = 0;
                await playBeats(2, 4);

                expect(posted).toEqual(restartedAtTwo);
            });

            it.each([
                { mute: 'track', muted: { trackMuted: true } },
                { mute: 'clip', muted: { clipMuted: true } },
            ])(
                'owes nothing to the next session once the scheduler is disposed during a $mute mute',
                async ({ muted }) => {
                    const posted = recordGrandBoule();
                    loadMutedState({});
                    await playBeats(0, 2);
                    loadMutedState(muted);
                    await playBeats(2, 3);

                    disposePlayheadScheduler();
                    loadMutedState({});
                    posted.length = 0;
                    await playBeats(2, 4);

                    expect(posted).toEqual(restartedAtTwo);
                }
            );
        });
    });
});
