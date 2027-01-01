import '../../../__tests__/scheduleMidiNotesMocks';

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { projectClipMidiEvents, shouldPlayMidiEvent } from '#/modules/MIDI/useCases';
import { scheduleNote } from '#/modules/Synth/useCases';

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

    it.each([
        { recordingPassIndex: 1, heard: [67] },
        { recordingPassIndex: undefined, heard: [72, 67] },
    ])(
        'plays only the selected pass of a raw recording clip (pass $recordingPassIndex)',
        async ({ recordingPassIndex, heard }) => {
            const sourceClip = midiClip({ startBeat: 0, endBeat: 4, midiOffsetBeats: 3.5 });
            const track = midiTrack({ clips: [sourceClip] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                probabilitySeed: 0xdecafbad,
                notesByClipId: {
                    'clip-1': [
                        // The earlier pass's last row, inside the window the selected pass reads.
                        {
                            id: 'held-previous',
                            pitch: 72,
                            startBeat: 3.75,
                            duration: 1,
                            velocity: 100,
                            recordingPassIndex: 0,
                        },
                        {
                            id: 'selected-row',
                            pitch: 67,
                            startBeat: 4.5,
                            duration: 1,
                            velocity: 100,
                            recordingPassIndex: 1,
                        },
                    ],
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            };
            vi.mocked(resolveClipsWithComping).mockReturnValue([
                {
                    ...sourceClip,
                    regionStartBeat: 0,
                    regionEndBeat: 4,
                    sourceStartBeat: 0,
                    midiTakeId: 'selected',
                    midiTakeRecordingPassIndex: recordingPassIndex,
                },
            ]);

            await scheduleMidiNotes(0, 2, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(vi.mocked(scheduleNote).mock.calls.map(([, , pitch]) => pitch)).toEqual(heard);
        }
    );

    it('schedules selected frozen source in both first and rolling WebAudio windows', async () => {
        // A looping comp restarts the take each loop length, as live does.
        const sourceClip = midiClip({ startBeat: 0, endBeat: 8, loopEnabled: true, loopLength: 4 });
        const track = midiTrack({ clips: [sourceClip] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            probabilitySeed: 0xdecafbad,
            notesByClipId: {
                'clip-1': [{ id: 'ordinary-row', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        };
        vi.mocked(resolveClipsWithComping).mockReturnValue([
            {
                ...sourceClip,
                regionStartBeat: 0,
                regionEndBeat: 8,
                sourceStartBeat: 0,
                midiTakeId: 'selected',
                midiTakeRecordingPassIndex: 1,
                midiTakeSource: {
                    sourceClipId: 'clip-1',
                    sourceEntryBeat: 5,
                    sourceEndBeat: 9,
                    phaseHeadBeat: 0,
                    passLengthBeats: 4,
                    rows: {
                        notes: {
                            present: true,
                            value: [
                                {
                                    id: 'held-previous',
                                    pitch: 72,
                                    startBeat: 4.75,
                                    duration: 1,
                                    velocity: 100,
                                    recordingPassIndex: 0,
                                },
                                {
                                    id: 'selected-row',
                                    pitch: 67,
                                    startBeat: 5.5,
                                    duration: 1,
                                    velocity: 100,
                                    recordingPassIndex: 1,
                                },
                            ],
                        },
                        controlChanges: { present: false, value: [] },
                        pitchBends: { present: false, value: [] },
                    },
                },
            },
        ]);

        await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
        await scheduleMidiNotes(4, 5, 4, new Set<string>(), [], defaultTransportState, 120);

        expect(vi.mocked(scheduleNote).mock.calls.map(([, , pitch]) => pitch)).toEqual([67, 67]);
        expect(shouldPlayMidiEvent).toHaveBeenCalledWith(
            expect.objectContaining({
                clipId: 'clip-1',
                eventId: 'selected-row',
                absoluteOccurrenceIndex: 1,
            })
        );
    });

    it('schedules a frozen first pass’s run-up under a comp that ends at the take start', async () => {
        // Recorded from 6 in loop [8, 12): the first pass's take opens on the loop, its run-up before it.
        const sourceClip = midiClip({ startBeat: 6, endBeat: 13 });
        const track = midiTrack({ clips: [sourceClip] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            probabilitySeed: 0xdecafbad,
            notesByClipId: { 'clip-1': [] },
            ccByClipId: {},
            pitchBendByClipId: {},
        };
        vi.mocked(resolveClipsWithComping).mockReturnValue([
            {
                ...sourceClip,
                endBeat: 8,
                regionStartBeat: 6,
                regionEndBeat: 8,
                sourceStartBeat: 6,
                midiTakeId: 'first-pass',
                midiTakeRecordingPassIndex: 0,
                midiTakeSource: {
                    sourceClipId: 'clip-1',
                    sourceEntryBeat: 2,
                    sourceEndBeat: 6,
                    phaseHeadBeat: 8,
                    passLengthBeats: 4,
                    rows: {
                        notes: {
                            present: true,
                            value: [
                                {
                                    id: 'run-up',
                                    pitch: 61,
                                    startBeat: 0.5,
                                    duration: 0.25,
                                    velocity: 100,
                                    recordingPassIndex: 0,
                                },
                            ],
                        },
                        controlChanges: { present: false, value: [] },
                        pitchBends: { present: false, value: [] },
                    },
                },
            },
        ]);

        await scheduleMidiNotes(6, 8, 6, new Set<string>(), [], defaultTransportState, 120);

        expect(vi.mocked(scheduleNote).mock.calls.map(([, , pitch]) => pitch)).toEqual([61]);
        expect(shouldPlayMidiEvent).toHaveBeenCalledWith(
            expect.objectContaining({ eventId: 'run-up', absoluteOccurrenceIndex: 0 })
        );
    });

    it('schedules a frozen take in a looping comp that opens mid-pass as live comp playback does, over two repeats', async () => {
        // Pass 1 of a loop [0, 4) recording reads source 5 at its pass head 0. The comp opens a beat into
        // the pass, so live restarts every loop length from beat 1 reading source 6 there: 63, a beat past
        // the pass end, closes the first repeat and 64, before the read, folds into its tail.
        const rows = [
            { id: 'fold', pitch: 64, startBeat: 5.75, duration: 0.25, velocity: 100 },
            { id: 'early', pitch: 61, startBeat: 6.25, duration: 0.25, velocity: 100 },
            { id: 'tagged', pitch: 62, startBeat: 7.5, duration: 0.25, velocity: 100, recordingPassIndex: 1 },
            { id: 'past-pass', pitch: 63, startBeat: 9.5, duration: 0.25, velocity: 100 },
        ];
        vi.mocked(projectClipMidiEvents).mockImplementation(realMidiUseCases.projectClipMidiEvents);
        const sourceClip = midiClip({ startBeat: 0, endBeat: 9, loopEnabled: true, loopLength: 4 });
        const fragment = {
            ...sourceClip,
            startBeat: 1,
            regionStartBeat: 1,
            regionEndBeat: 9,
            sourceStartBeat: -5,
            midiOffsetBeats: 6,
            midiTakeRecordingPassIndex: 1,
        };
        (trackStore as { value: unknown }).value = { tracks: [midiTrack({ clips: [sourceClip] })] };
        const heard = async (frozen: boolean) => {
            vi.mocked(scheduleNote).mockClear();
            (midiStore as { value: unknown }).value = {
                probabilitySeed: 0xdecafbad,
                notesByClipId: { 'clip-1': frozen ? [] : rows },
                ccByClipId: {},
                pitchBendByClipId: {},
            };
            let resolved: ReturnType<typeof resolveClipsWithComping>[number] = fragment;
            if (frozen) {
                resolved = {
                    ...fragment,
                    midiTakeId: 'pass-1',
                    midiTakeSource: {
                        sourceClipId: 'clip-1',
                        sourceEntryBeat: 5,
                        sourceEndBeat: 9,
                        phaseHeadBeat: 0,
                        passLengthBeats: 4,
                        rows: {
                            notes: { present: true, value: rows },
                            controlChanges: { present: false, value: [] },
                            pitchBends: { present: false, value: [] },
                        },
                    },
                };
            }
            vi.mocked(resolveClipsWithComping).mockReturnValue([resolved]);
            await scheduleMidiNotes(0, 9, 0, new Set<string>(), [], defaultTransportState, 120);
            return vi
                .mocked(scheduleNote)
                .mock.calls.map(([, , pitch, time]) => [pitch, time])
                .sort((left, right) => Number(left[1]) - Number(right[1]));
        };

        const live = await heard(false);
        const frozen = await heard(true);

        expect(live.map(([pitch]) => pitch)).toEqual([61, 62, 63, 64, 61, 62, 63, 64]);
        expect(frozen).toEqual(live);
    });
});
