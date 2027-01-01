import '../../../__tests__/scheduleMidiNotesMocks';

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { getSynthParamsForTrack } from '#/modules/Arrangement/useCases';
import { ensureTrackStrip } from '#/modules/AudioEngine/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { projectClipMidiEvents, transposeForChordTrack } from '#/modules/MIDI/useCases';
import { scheduleNote } from '#/modules/Synth/useCases';

import {
    injectedWithheldDeviceTypes,
    midiClip,
    midiTrack,
    resetScheduleMidiNotesMocks,
} from '../../../__tests__/scheduleMidiNotesHarness';
import { defaultTransportState } from '../../../models/TransportState';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

describe('scheduleMidiNotes', () => {
    beforeEach(resetScheduleMidiNotesMocks);

    // Crumbs' catalog id carries the `builtin-` prefix, so it was absent from
    // the worklet-synth table and a Crumbs track fell through to the fallback
    // sawtooth here — while the offline render, once Crumbs became renderable,
    // voiced the real sampler. Live and the export have to reach the same
    // engine, and the fallback substituting for a sampler is the "plausible
    // wrong instrument" failure, not a graceful degradation.
    it('routes a Crumbs track to its sampler rather than the fallback synth', async () => {
        const noteOn = vi.fn();
        const noteOff = vi.fn();
        const track = midiTrack({
            clips: [midiClip()],
            devices: [{ id: 'crumbs-1', type: 'builtin-crumbs' }],
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: {
                'clip-1': [{ id: 'n1', pitch: 62, startBeat: 0.25, duration: 0.5, velocity: 96 }],
            },
        };
        vi.mocked(ensureTrackStrip).mockReturnValue({
            gainNode: {},
            preFaderTap: { connect: vi.fn() },
            deviceNodes: [
                {
                    deviceId: 'crumbs-1',
                    type: 'builtin-crumbs',
                    crumbsControls: { ready: true, noteOn, noteOff },
                },
            ],
        } as never);

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(scheduleNote).not.toHaveBeenCalled();
        // Every slot, not just pitch and velocity. Crumbs' node was written
        // against Toaster's pad order at first — `(pad, velocity, midiNote?,
        // sampleFrame?)` — which put this call's `sampleFrame` in a slot Crumbs
        // discards and its channel in `sampleFrame`, voicing every note at
        // frame 0. All four slots are `number`, so only asserting the values
        // catches it. At 120 bpm / 48 kHz, beat 0.25 is frame 6000 and the note
        // ends half a beat later at 18000.
        expect(noteOn.mock.calls[0]).toEqual([62, 96, 6000, 0]);
        expect(noteOff.mock.calls[0]).toEqual([62, 18000, 0]);
    });

    describe('a device the build withholds', () => {
        beforeEach(() => {
            injectedWithheldDeviceTypes.add('grand-boule');
        });

        function givenNoteOnTrack(deviceType: string) {
            const track = midiTrack({ clips: [midiClip()], devices: [{ id: 'd-1', type: deviceType }] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'n1', pitch: 64, startBeat: 0.5, duration: 0.5, velocity: 100 }],
                },
            };
        }

        it('routes the notes nowhere rather than onto the fallback synth', async () => {
            // `grand-boule` is a worklet synth in this scheduler's own table, so
            // without the admission question its notes land in the terminal
            // `else` and are voiced on the builtin sawtooth.
            givenNoteOnTrack('grand-boule');

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleNote).not.toHaveBeenCalled();
            // The fallback's parameters are not even fetched: the substitution
            // is refused before it is configured, not after.
            expect(getSynthParamsForTrack).not.toHaveBeenCalled();
        });

        it('leaves a device missing for an environment reason on its fallback', async () => {
            // The control, and the reason admission is asked rather than
            // `deviceNodes` inspected. Fermenter is admitted; its node is absent
            // here the way a failed worklet construction leaves it absent. That
            // device was supposed to work and the user can fix it, so its
            // long-standing fallback behaviour must survive this change.
            givenNoteOnTrack('fermenter');

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(vi.mocked(scheduleNote).mock.calls[0]?.[2]).toBe(64);
        });

        // A rack can hold more than one note-capable device, and the dispatch
        // tries exactly one of them: the first of its category, with no
        // fall-through to a second. These two pin the lookup to that same
        // choice. Read them as a pair — the only difference between them is
        // rack order, and the answers are opposite, which is what proves the
        // lookup is reading the order rather than the set.
        it('keeps the fallback when an admitted instrument sits ahead of a withheld one', async () => {
            // `fermenter` is admitted and is what the dispatch selects; it has
            // no node here, the way a missing worklet asset or a reload leaves
            // it. Its long-standing fallback must survive. A whole-rack scan
            // instead reports the `grand-boule` behind it — a device the notes
            // would never have reached — and drops them.
            const track = midiTrack({
                clips: [midiClip()],
                devices: [
                    { id: 'd-1', type: 'fermenter' },
                    { id: 'd-2', type: 'grand-boule' },
                ],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'n1', pitch: 64, startBeat: 0.5, duration: 0.5, velocity: 100 }],
                },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(vi.mocked(scheduleNote).mock.calls[0]?.[2]).toBe(64);
        });

        it('silences the same rack when the withheld instrument sits first', async () => {
            const track = midiTrack({
                clips: [midiClip()],
                devices: [
                    { id: 'd-2', type: 'grand-boule' },
                    { id: 'd-1', type: 'fermenter' },
                ],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'n1', pitch: 64, startBeat: 0.5, duration: 0.5, velocity: 100 }],
                },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleNote).not.toHaveBeenCalled();
        });

        // The one topology where the voicing device is not on the track being
        // scheduled. A toaster child's notes are dispatched to the *parent's*
        // toaster device, so a lookup over `track.devices` alone answers
        // "nothing withheld" here and hands the pad's part to the fallback
        // sawtooth — this pull request's own defect, surviving in a corner of
        // its own fix.
        it('routes a toaster child nowhere when the parent toaster is withheld', async () => {
            injectedWithheldDeviceTypes.add('toaster');
            const parent = midiTrack({
                id: 'toaster-parent',
                kind: 'folder',
                devices: [{ id: 'toaster', type: 'toaster' }],
            });
            const child = midiTrack({ parentId: 'toaster-parent', clips: [midiClip()] });
            (trackStore as { value: unknown }).value = { tracks: [parent, child] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'n1', pitch: 36, startBeat: 1, duration: 0.25, velocity: 100 }],
                },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleNote).not.toHaveBeenCalled();
        });

        // A live parent must not be silenced by the widened lookup, and a child
        // carrying its own withheld instrument under that live parent must still
        // play the parent's toaster: the toaster is what voices those notes, so
        // the child's own device never sounded in this topology and silencing it
        // would be a regression rather than a fix.
        it('leaves a toaster child on the parent toaster when only the child device is withheld', async () => {
            injectedWithheldDeviceTypes.add('fermenter');
            const toasterNoteOn = vi.fn();
            const parent = midiTrack({
                id: 'toaster-parent',
                kind: 'folder',
                devices: [{ id: 'toaster', type: 'toaster', parameterValues: {} }],
            });
            const child = midiTrack({
                parentId: 'toaster-parent',
                clips: [midiClip()],
                devices: [{ id: 'd-1', type: 'fermenter' }],
            });
            (trackStore as { value: unknown }).value = { tracks: [parent, child] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'n1', pitch: 36, startBeat: 1, duration: 0.25, velocity: 100 }],
                },
            };
            vi.mocked(ensureTrackStrip).mockImplementation(
                (trackId) =>
                    ({
                        gainNode: {},
                        preFaderTap: { connect: vi.fn() },
                        deviceNodes: (() => {
                            if (trackId === 'toaster-parent') {
                                return [
                                    {
                                        deviceId: 'toaster',
                                        type: 'toaster',
                                        toasterControls: { ready: true, noteOn: toasterNoteOn },
                                    },
                                ];
                            }
                            return [];
                        })(),
                    }) as never
            );

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(toasterNoteOn).toHaveBeenCalledTimes(1);
            expect(scheduleNote).not.toHaveBeenCalled();
        });
    });

    it('does not schedule synth when MIDI store is uninitialized', async () => {
        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(getSynthParamsForTrack).not.toHaveBeenCalled();
    });

    it('should project the canonical clip assignment before transport scheduling', async () => {
        const track = midiTrack({ clips: [midiClip()] });
        const source = [{ id: 'n1', pitch: 60, startBeat: 0.25, duration: 0.25, velocity: 100 }];
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = { notesByClipId: { 'clip-1': source } };
        vi.mocked(projectClipMidiEvents).mockReturnValue([{ ...source[0]!, startBeat: 0.5, velocity: 40 }]);

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(projectClipMidiEvents).toHaveBeenCalledWith({
            events: [source[0]],
            clipId: 'clip-1',
            clipStartBeat: 0,
            clipEndBeat: 4,
            iterationStartBeat: 0,
            loopLengthBeats: 4,
            midiOffsetBeats: 0,
            loopEnabled: false,
            clipGrooveAlreadyApplied: false,
            eventsAreAbsolute: false,
        });
        expect(vi.mocked(scheduleNote).mock.calls[0]?.[3]).toBe(0.25);
        expect(vi.mocked(scheduleNote).mock.calls[0]?.[5]).toBe(40);
    });

    it('does not chord-project live Toaster child notes', async () => {
        const toasterNoteOn = vi.fn();
        const parent = midiTrack({
            id: 'toaster-parent',
            kind: 'folder',
            devices: [{ id: 'toaster', type: 'toaster' }],
        });
        const child = midiTrack({
            parentId: 'toaster-parent',
            clips: [midiClip()],
            followChordTrack: true,
        });
        (trackStore as { value: unknown }).value = { tracks: [parent, child] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: {
                'clip-1': [{ id: 'n1', pitch: 36, startBeat: 1, duration: 0.25, velocity: 100 }],
            },
        };
        vi.mocked(ensureTrackStrip).mockImplementation(
            (trackId) =>
                ({
                    gainNode: {},
                    preFaderTap: { connect: vi.fn() },
                    deviceNodes: (() => {
                        if (trackId === 'toaster-parent') {
                            return [
                                {
                                    deviceId: 'toaster',
                                    type: 'toaster',
                                    toasterControls: { ready: true, noteOn: toasterNoteOn },
                                },
                            ];
                        }
                        return [];
                    })(),
                }) as never
        );

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(toasterNoteOn).toHaveBeenCalledTimes(1);
        expect(toasterNoteOn).toHaveBeenCalledWith(0, 100, 60, expect.any(Number));
        expect(transposeForChordTrack).not.toHaveBeenCalled();
    });

    it('maps direct Toaster-track GM notes to pads with neutral tuning', async () => {
        const toasterNoteOn = vi.fn();
        const parent = midiTrack({
            id: 'toaster-parent',
            clips: [midiClip()],
            devices: [{ id: 'toaster', type: 'toaster' }],
        });
        (trackStore as { value: unknown }).value = { tracks: [parent] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: {
                'clip-1': [
                    { id: 'n1', pitch: 36, startBeat: 1, duration: 0.25, velocity: 100 },
                    { id: 'n2', pitch: 60, startBeat: 2, duration: 0.25, velocity: 90 },
                ],
            },
        };
        vi.mocked(ensureTrackStrip).mockReturnValue({
            gainNode: {},
            preFaderTap: { connect: vi.fn() },
            deviceNodes: [
                { deviceId: 'toaster', type: 'toaster', toasterControls: { ready: true, noteOn: toasterNoteOn } },
            ],
        } as never);

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(toasterNoteOn).toHaveBeenNthCalledWith(1, 0, 100, 60, expect.any(Number));
        expect(toasterNoteOn).toHaveBeenNthCalledWith(2, 0, 90, 60, expect.any(Number));
    });
});
