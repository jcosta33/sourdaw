import '../../../__tests__/scheduleMidiNotesMocks';

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { projectClipMidiEvents } from '#/modules/MIDI/useCases';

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
import { releaseStoredControllers } from '../releaseStoredControllers';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

describe('scheduleMidiNotes', () => {
    beforeEach(resetScheduleMidiNotesMocks);

    // At 120 BPM and 48 kHz a beat is 24 000 frames, and the clock stands at
    // zero, so a stored move at beat N is posted at frame N * 24 000.
    describe('stored clip controllers', () => {
        describe('stored controllers through the real projection and release', () => {
            it('posts selected frozen pedal rows on first and rolling pass windows instead of ordinary rows', async () => {
                useRealProjections();
                const handleCc = vi.fn();
                stripWith({
                    type: 'levain',
                    deviceId: 'lv-1',
                    levainControls: {
                        ready: true,
                        noteOn: vi.fn(),
                        noteOff: vi.fn(),
                        noteExpression: vi.fn(),
                        handleCc,
                    },
                });
                const sourceClip = midiClip({ startBeat: 0, endBeat: 8, loopEnabled: true, loopLength: 4 });
                const track = midiTrack({ clips: [sourceClip], devices: [{ id: 'lv-1', type: 'levain' }] });
                (trackStore as { value: unknown }).value = { tracks: [track] };
                (midiStore as { value: unknown }).value = {
                    notesByClipId: { 'clip-1': [] },
                    ccByClipId: { 'clip-1': [storedController('ordinary', 64, 0, 1)] },
                    pitchBendByClipId: {},
                };
                vi.mocked(resolveClipsWithComping).mockReturnValue([
                    {
                        ...sourceClip,
                        regionStartBeat: 0,
                        regionEndBeat: 8,
                        sourceStartBeat: 0,
                        midiTakeId: 'selected',
                        midiTakeSource: {
                            sourceClipId: 'clip-1',
                            sourceEntryBeat: 5,
                            sourceEndBeat: 9,
                            phaseHeadBeat: 0,
                            passLengthBeats: 4,
                            rows: {
                                notes: { present: true, value: [] },
                                controlChanges: {
                                    present: true,
                                    value: [storedController('selected', 64, 127, 5.25)],
                                },
                                pitchBends: { present: true, value: [] },
                            },
                        },
                    },
                ]);

                await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
                await scheduleMidiNotes(4, 5, 4, new Set<string>(), [], defaultTransportState, 120);

                expect(handleCc.mock.calls).toEqual([
                    [64, 127, BEAT_FRAMES / 4, true],
                    [64, 127, BEAT_FRAMES / 4, true],
                ]);
            });
            it('releases every pedal and controller a real schedule left engaged, on stop', async () => {
                const levain = {
                    ready: true,
                    noteOn: vi.fn(),
                    noteOff: vi.fn(),
                    noteExpression: vi.fn(),
                    handleCc: vi.fn(),
                };
                const grandBoule = {
                    ready: true,
                    noteOn: vi.fn(),
                    noteOff: vi.fn(),
                    noteExpression: vi.fn(),
                    setSustain: vi.fn(),
                    setSostenuto: vi.fn(),
                    setUnaCorda: vi.fn(),
                };
                const nodes: Record<string, Record<string, unknown>> = {
                    'levain-track': { type: 'levain', deviceId: 'levain-1', levainControls: levain },
                    'gb-track': { type: 'grand-boule', deviceId: 'gb-1', grandBouleControls: grandBoule },
                };
                engineStub.nodesFor = (trackId) => [nodes[trackId]];
                (trackStore as { value: unknown }).value = {
                    tracks: [
                        midiTrack({
                            id: 'levain-track',
                            clips: [midiClip({ id: 'levain-clip' })],
                            devices: [{ id: 'levain-1', type: 'levain' }],
                        }),
                        midiTrack({
                            id: 'gb-track',
                            clips: [midiClip({ id: 'gb-clip' })],
                            devices: [{ id: 'gb-1', type: 'grand-boule' }],
                        }),
                    ],
                };
                (midiStore as { value: unknown }).value = {
                    notesByClipId: { 'levain-clip': [], 'gb-clip': [] },
                    ccByClipId: {
                        'levain-clip': [storedController('sustain', 64, 127, 1)],
                        'gb-clip': [
                            storedController('sostenuto', 66, 127, 1),
                            storedController('unaCorda', 67, 127, 1),
                        ],
                    },
                };

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);
                expect(levain.handleCc).toHaveBeenCalledExactlyOnceWith(64, 127, BEAT_FRAMES, true);
                expect(grandBoule.setSostenuto).toHaveBeenCalledExactlyOnceWith(true, BEAT_FRAMES, true);
                expect(grandBoule.setUnaCorda).toHaveBeenCalledExactlyOnceWith(true, BEAT_FRAMES, true);

                releaseStoredControllers();

                expect(levain.handleCc).toHaveBeenLastCalledWith(64, 0, undefined, true);
                expect(grandBoule.setSostenuto).toHaveBeenLastCalledWith(false, undefined, true);
                expect(grandBoule.setUnaCorda).toHaveBeenLastCalledWith(false, undefined, true);
                expect(grandBoule.setSustain).not.toHaveBeenCalled();
            });

            it('opens each loop pass with the value carried into it, through the real projection', async () => {
                // 4 beats of a clip looping every 2 over content that starts 1 beat
                // in: the row before the offset is the value in force at each head.
                useRealProjections();
                const setSustain = vi.fn();
                stripWith({
                    type: 'grand-boule',
                    deviceId: 'gb-1',
                    grandBouleControls: {
                        ready: true,
                        noteOn: vi.fn(),
                        noteOff: vi.fn(),
                        noteExpression: vi.fn(),
                        setSustain,
                        setSostenuto: vi.fn(),
                        setUnaCorda: vi.fn(),
                    },
                });
                const track = midiTrack({
                    clips: [midiClip({ endBeat: 4, loopEnabled: true, loopLength: 2, midiOffsetBeats: 1 })],
                    devices: [{ id: 'gb-1', type: 'grand-boule' }],
                });
                (trackStore as { value: unknown }).value = { tracks: [track] };
                (midiStore as { value: unknown }).value = {
                    notesByClipId: { 'clip-1': [] },
                    ccByClipId: { 'clip-1': [storedController('held', 64, 127, 0.5)] },
                };

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(setSustain.mock.calls).toEqual([
                    [1, 0, true],
                    [1, 2 * BEAT_FRAMES, true],
                ]);
            });

            it('moves a grooved note but keeps its controller at the ungrooved frame', async () => {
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
                vi.mocked(projectClipMidiEvents).mockImplementation((input) =>
                    input.events.map((event) => ({
                        ...event,
                        startBeat: input.iterationStartBeat + event.startBeat - input.midiOffsetBeats + 0.25,
                    }))
                );
                loadTrack('grand-boule', 'gb-1', {
                    notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 1, duration: 0.5, velocity: 100 }] },
                    ccByClipId: { 'clip-1': [storedController('down', 64, 127, 1)] },
                });

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(posted).toEqual([`sustain 1 @${BEAT_FRAMES}`, `on 60 @${BEAT_FRAMES + BEAT_FRAMES / 4}`]);
            });
        });
    });
});
