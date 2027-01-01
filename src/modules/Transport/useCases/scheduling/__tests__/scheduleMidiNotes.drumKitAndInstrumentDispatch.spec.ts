import '../../../__tests__/scheduleMidiNotesMocks';

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { getDrumKitByIndex, scheduleFaustNote } from '#/modules/AudioEngine/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { getDrumKitDefByIndex, scheduleDrumKitNote, scheduleKitNote, scheduleNote } from '#/modules/Synth/useCases';
import { dbToGain } from '#/utils/audioLevelLaw';

import {
    engineStub,
    FAUST_INSTRUMENT_TYPE,
    KIT_808_DEF,
    midiClip,
    midiTrack,
    resetScheduleMidiNotesMocks,
} from '../../../__tests__/scheduleMidiNotesHarness';
import { defaultTransportState } from '../../../models/TransportState';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

describe('scheduleMidiNotes', () => {
    beforeEach(resetScheduleMidiNotesMocks);

    describe('per-track dispatch decision (§154.3)', () => {
        it('routes a drum-kit-def track through scheduleDrumKitNote', async () => {
            vi.mocked(getDrumKitDefByIndex).mockReturnValue({ id: 'kit-1', voices: [] } as never);
            const track = midiTrack({
                clips: [midiClip({ gain: 0.9 })],
                devices: [{ id: 'dk', type: 'builtin-drum-kit', parameterValues: { kit: 0, level: -6 } }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 36, startBeat: 0, duration: 0.25, velocity: 110 }] },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleDrumKitNote).toHaveBeenCalledTimes(1);
            // Clip gain, then the kit's own level as a linear gain.
            expect(vi.mocked(scheduleDrumKitNote).mock.calls[0]?.slice(5)).toEqual([110, 0.9, dbToGain(-6)]);
            expect(scheduleKitNote).not.toHaveBeenCalled();
            expect(scheduleNote).not.toHaveBeenCalled();
        });

        it.each([0.8, 0.6])(
            'plays a saved kit holding legacy gain %s and no level at unity, as it played before',
            async (gain) => {
                vi.mocked(getDrumKitDefByIndex).mockReturnValue({ id: 'kit-1', voices: [] } as never);
                const track = midiTrack({
                    clips: [midiClip()],
                    devices: [{ id: 'dk', type: 'builtin-drum-kit', parameterValues: { kit: 0, gain } }],
                });
                (trackStore as { value: unknown }).value = { tracks: [track] };
                (midiStore as { value: unknown }).value = {
                    notesByClipId: {
                        'clip-1': [{ id: 'n1', pitch: 36, startBeat: 0, duration: 0.25, velocity: 110 }],
                    },
                };

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(vi.mocked(scheduleDrumKitNote).mock.calls[0]?.slice(5)).toEqual([110, 1, 1]);
            }
        );

        it('routes a resolved-drum-kit track through scheduleKitNote with the note duration', async () => {
            // clearAllMocks() in beforeEach resets call counts but NOT the
            // mockReturnValue the drum-kit-def test set on getDrumKitDefByIndex;
            // that residual would make resolveDrumKitDef truthy and steal the
            // dispatch into the scheduleDrumKitNote arm. Reset both resolvers so
            // the kit-def arm is null and resolveDrumKit wins.
            vi.mocked(getDrumKitDefByIndex).mockReturnValue(null);
            vi.mocked(getDrumKitByIndex).mockReturnValue({
                id: 'kit-a',
                voices: [{ name: 'kick', pitchRange: [35, 42], params: {} as never }],
            } as never);
            const track = midiTrack({
                clips: [midiClip()],
                devices: [{ id: 'dk', type: 'builtin-drum-kit', parameterValues: { kit: 0, gain: 0.7 } }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 38, startBeat: 0, duration: 0.5, velocity: 95 }] },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleKitNote).toHaveBeenCalledTimes(1);
            // The legacy gain is inert: no level, so the kit plays at unity.
            expect(vi.mocked(scheduleKitNote).mock.calls[0]?.slice(6)).toEqual([95, 1, 1]);
            // The resolved kit (not the kit-def) carries the note duration, so the
            // call reaches scheduleKitNote rather than the one-shot drumKitDef path.
            expect(scheduleDrumKitNote).not.toHaveBeenCalled();
            expect(scheduleNote).not.toHaveBeenCalled();
        });

        // The first instrument in chain order receives the notes, as the export,
        // live input and audition voice them: a kit behind Levain is not the
        // receiver, however the kit resolves.
        it('sends a levain ahead of an 808 to the levain, never the kit', async () => {
            expect(KIT_808_DEF).not.toBeNull();
            vi.mocked(getDrumKitDefByIndex).mockReturnValue(KIT_808_DEF);
            const noteOn = vi.fn();
            engineStub.nodesFor = () => [
                {
                    type: 'levain',
                    deviceId: 'levain-1',
                    levainControls: { ready: true, noteOn, noteOff: vi.fn(), noteExpression: vi.fn() },
                },
            ];
            const track = midiTrack({
                clips: [midiClip()],
                devices: [
                    { id: 'levain-1', type: 'levain', parameterValues: {} },
                    { id: 'drum-1', type: 'builtin-drum-machine-808', parameterValues: { kit: 0 } },
                ],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 36, startBeat: 0, duration: 0.5, velocity: 110 }] },
                ccByClipId: {},
            };

            try {
                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);
            } finally {
                vi.mocked(getDrumKitDefByIndex).mockReturnValue(null);
            }

            expect(noteOn).toHaveBeenCalledOnce();
            expect(noteOn.mock.calls[0]?.[0]).toBe(36);
            expect(scheduleDrumKitNote).not.toHaveBeenCalled();
            expect(scheduleKitNote).not.toHaveBeenCalled();
            expect(scheduleNote).not.toHaveBeenCalled();
        });

        it('sends a faust instrument ahead of a levain to the faust instrument, never the levain', async () => {
            const levainNoteOn = vi.fn();
            engineStub.nodesFor = () => [
                {
                    type: FAUST_INSTRUMENT_TYPE,
                    deviceId: 'f1',
                    controller: { ready: true, keyOn: vi.fn(), keyOff: vi.fn() },
                },
                {
                    type: 'levain',
                    deviceId: 'levain-1',
                    levainControls: { ready: true, noteOn: levainNoteOn, noteOff: vi.fn(), noteExpression: vi.fn() },
                },
            ];
            const track = midiTrack({
                clips: [midiClip()],
                devices: [
                    { id: 'f1', type: FAUST_INSTRUMENT_TYPE, parameterValues: {} },
                    { id: 'levain-1', type: 'levain', parameterValues: {} },
                ],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 80 }] },
                ccByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleFaustNote).toHaveBeenCalledOnce();
            expect(vi.mocked(scheduleFaustNote).mock.calls[0]?.slice(0, 3)).toEqual(['track-1', 'f1', 60]);
            expect(levainNoteOn).not.toHaveBeenCalled();
            expect(scheduleNote).not.toHaveBeenCalled();
        });

        it('sends a levain ahead of a toaster to the levain, never the toaster', async () => {
            const levainNoteOn = vi.fn();
            const toasterNoteOn = vi.fn();
            engineStub.nodesFor = () => [
                {
                    type: 'levain',
                    deviceId: 'levain-1',
                    levainControls: { ready: true, noteOn: levainNoteOn, noteOff: vi.fn(), noteExpression: vi.fn() },
                },
                { type: 'toaster', deviceId: 'toaster-1', toasterControls: { ready: true, noteOn: toasterNoteOn } },
            ];
            const track = midiTrack({
                clips: [midiClip()],
                devices: [
                    { id: 'levain-1', type: 'levain', parameterValues: {} },
                    { id: 'toaster-1', type: 'toaster', parameterValues: {} },
                ],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 36, startBeat: 0, duration: 0.5, velocity: 100 }] },
                ccByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(levainNoteOn).toHaveBeenCalledOnce();
            expect(levainNoteOn.mock.calls[0]?.[0]).toBe(36);
            expect(toasterNoteOn).not.toHaveBeenCalled();
            expect(scheduleNote).not.toHaveBeenCalled();
        });
    });
});
