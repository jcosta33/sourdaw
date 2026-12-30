import '../../../__tests__/scheduleMidiNotesMocks';

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { ensureTrackStrip, scheduleFaustNote } from '#/modules/AudioEngine/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { isFaustInstrumentModule } from '#/modules/PluginHost/useCases';
import { scheduleNote } from '#/modules/Synth/useCases';

import {
    engineStub,
    FAUST_EFFECT_TYPE,
    FAUST_INSTRUMENT_TYPE,
    midiClip,
    midiTrack,
    resetScheduleMidiNotesMocks,
} from '../../../__tests__/scheduleMidiNotesHarness';
import { defaultTransportState } from '../../../models/TransportState';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

describe('scheduleMidiNotes', () => {
    beforeEach(resetScheduleMidiNotesMocks);

    describe('per-track dispatch decision (§154.3)', () => {
        // A bypassed instrument keeps the notes and plays none, as a deactivated
        // instrument does in a DAW and as the export renders it: neither the
        // instrument behind it nor the default synth takes them.
        it('plays nothing for a bypassed receiving instrument', async () => {
            const levainNoteOn = vi.fn();
            const fermenterNoteOn = vi.fn();
            engineStub.nodesFor = () => [
                {
                    type: 'levain',
                    deviceId: 'levain-1',
                    levainControls: { ready: true, noteOn: levainNoteOn, noteOff: vi.fn(), noteExpression: vi.fn() },
                },
                {
                    type: 'fermenter',
                    deviceId: 'fermenter-1',
                    fermenterControls: {
                        ready: true,
                        noteOn: fermenterNoteOn,
                        noteOff: vi.fn(),
                        noteExpression: vi.fn(),
                    },
                },
            ];
            const track = midiTrack({
                clips: [midiClip()],
                devices: [
                    { id: 'levain-1', type: 'levain', bypassed: true, parameterValues: {} },
                    { id: 'fermenter-1', type: 'fermenter', bypassed: false, parameterValues: {} },
                ],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 90 }] },
                ccByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(levainNoteOn).not.toHaveBeenCalled();
            expect(fermenterNoteOn).not.toHaveBeenCalled();
            expect(scheduleNote).not.toHaveBeenCalled();
        });

        // A bypassed Toaster with live pads plays none of the notes routed to it,
        // whether the notes are its own track's or a child pad track's.
        it("plays no pad for a track's own bypassed Toaster", async () => {
            const toasterNoteOn = vi.fn();
            engineStub.nodesFor = () => [
                { type: 'toaster', deviceId: 'toaster-1', toasterControls: { ready: true, noteOn: toasterNoteOn } },
            ];
            const track = midiTrack({
                clips: [midiClip()],
                devices: [{ id: 'toaster-1', type: 'toaster', bypassed: true, parameterValues: {} }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 36, startBeat: 0, duration: 0.5, velocity: 100 }] },
                ccByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(toasterNoteOn).not.toHaveBeenCalled();
            expect(scheduleNote).not.toHaveBeenCalled();
        });

        it('plays no pad for a child track under a bypassed parent Toaster', async () => {
            const toasterNoteOn = vi.fn();
            engineStub.nodesFor = (trackId) => {
                if (trackId === 'toaster-parent') {
                    return [
                        {
                            type: 'toaster',
                            deviceId: 'toaster-1',
                            toasterControls: { ready: true, noteOn: toasterNoteOn },
                        },
                    ];
                }
                return [];
            };
            const parent = midiTrack({
                id: 'toaster-parent',
                kind: 'folder',
                devices: [{ id: 'toaster-1', type: 'toaster', bypassed: true, parameterValues: {} }],
            });
            const child = midiTrack({ id: 'pad-child', parentId: 'toaster-parent', clips: [midiClip()] });
            (trackStore as { value: unknown }).value = { tracks: [parent, child] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 100 }] },
                ccByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(toasterNoteOn).not.toHaveBeenCalled();
            expect(scheduleNote).not.toHaveBeenCalled();
        });

        it('routes a faust-device track through scheduleFaustNote', async () => {
            engineStub.nodesFor = () => [
                {
                    type: FAUST_INSTRUMENT_TYPE,
                    deviceId: 'f1',
                    controller: { ready: true, keyOn: vi.fn(), keyOff: vi.fn() },
                },
            ];
            const track = midiTrack({
                clips: [midiClip()],
                devices: [{ id: 'f1', type: FAUST_INSTRUMENT_TYPE }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 80 }] },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleFaustNote).toHaveBeenCalledTimes(1);
            // (trackId, deviceId, pitch, time, duration, velocity, noteGain)
            expect(scheduleFaustNote).toHaveBeenCalledWith(
                'track-1',
                'f1',
                60,
                expect.any(Number),
                expect.any(Number),
                80,
                1
            );
            expect(scheduleNote).not.toHaveBeenCalled();
        });

        /**
         * A MIDI track whose only Faust device is an *effect* has no instrument.
         * Writing freq/gain/gate into a reverb voices nothing, and because the
         * Faust branch is an `else if`, taking it also skips the builtin-synth
         * fallback — the part is silent live while the export renders it.
         */
        it('falls back to the builtin synth when the track carries only a faust effect', async () => {
            const track = midiTrack({
                clips: [midiClip()],
                devices: [{ id: 'fx1', type: FAUST_EFFECT_TYPE }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 80 }] },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleFaustNote).not.toHaveBeenCalled();
            expect(scheduleNote).toHaveBeenCalledTimes(1);
            // The fallback voices the note the clip actually holds, not a
            // placeholder: pitch 60 at velocity 80.
            expect(vi.mocked(scheduleNote).mock.calls[0]?.[2]).toBe(60);
            expect(vi.mocked(scheduleNote).mock.calls[0]?.[5]).toBe(80);
        });

        /**
         * Convergence, not one-sided correctness. `isFaustInstrumentModule` is the
         * predicate the offline path bottoms out in: `buildDeviceChain` injects it
         * into `createFaustStrategy`, which stores it as `FaustDeviceStrategy.acceptsNotes`,
         * which is the only thing that gives a chain entry `instrumentControls` —
         * and `scheduleTrackClips` picks its offline note target by
         * `deviceEntries.find((entry) => entry.instrumentControls)`. `isOfflineInstrumentDevice`
         * returns the same flag for the dry-bounce insert filter.
         *
         * So asserting live's routing decision *equals* that predicate for both
         * kinds of Faust module is the same statement as "live and offline send
         * this track's notes to the same device". A test that only asserted live
         * no longer matches effects would go green again the next time the two
         * predicates drift apart.
         */
        it.each([
            { label: 'instrument', deviceType: FAUST_INSTRUMENT_TYPE },
            { label: 'effect', deviceType: FAUST_EFFECT_TYPE },
        ])(
            'routes a faust $label exactly as the offline instrument predicate classifies it',
            async ({ deviceType }) => {
                engineStub.nodesFor = () => [
                    {
                        type: deviceType,
                        deviceId: 'faust-device',
                        controller: { ready: true, keyOn: vi.fn(), keyOff: vi.fn() },
                    },
                ];
                const track = midiTrack({
                    clips: [midiClip()],
                    devices: [{ id: 'faust-device', type: deviceType }],
                });
                (trackStore as { value: unknown }).value = { tracks: [track] };
                (midiStore as { value: unknown }).value = {
                    notesByClipId: {
                        'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 80 }],
                    },
                };

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                const offlineAcceptsNotes = isFaustInstrumentModule(deviceType);
                const liveSentNotesToTheFaustDevice = vi.mocked(scheduleFaustNote).mock.calls.length > 0;
                expect(liveSentNotesToTheFaustDevice).toBe(offlineAcceptsNotes);
                // And the note is voiced either way — exactly one of the two
                // targets takes it, so neither side can converge by both doing
                // nothing.
                const faustCalls = vi.mocked(scheduleFaustNote).mock.calls.length;
                const fallbackCalls = vi.mocked(scheduleNote).mock.calls.length;
                expect(faustCalls + fallbackCalls).toBe(1);
            }
        );

        it('passes a Levain note its canonical per-note articulation without changing pitch, velocity, or frame', async () => {
            const noteOn = vi.fn();
            const noteOff = vi.fn();
            vi.mocked(ensureTrackStrip).mockImplementation(
                () =>
                    ({
                        gainNode: {},
                        preFaderTap: { connect: vi.fn() },
                        deviceNodes: [
                            {
                                type: 'levain',
                                deviceId: 'levain-1',
                                levainControls: { ready: true, noteOn, noteOff, noteExpression: vi.fn() },
                            },
                        ],
                    }) as never
            );
            const track = midiTrack({
                clips: [midiClip()],
                devices: [{ id: 'levain-1', type: 'levain' }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [
                        {
                            id: 'n1',
                            pitch: 62,
                            startBeat: 0.25,
                            duration: 0.5,
                            velocity: 96,
                            channel: 4,
                            articulation: 'staccato',
                        },
                    ],
                },
                ccByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(noteOn).toHaveBeenCalledOnce();
            expect(noteOn).toHaveBeenCalledWith(62, 96, 6_000, { channel: 4, articulationId: 8 });
            expect(noteOff).toHaveBeenCalledWith(62, 18_000, 4);
        });

        it('routes a grand-boule worklet synth and normalises velocity by /127', async () => {
            const noteOn = vi.fn();
            const noteOff = vi.fn();
            vi.mocked(ensureTrackStrip).mockImplementation(
                () =>
                    ({
                        gainNode: {},
                        preFaderTap: { connect: vi.fn() },
                        deviceNodes: [
                            {
                                type: 'grand-boule',
                                deviceId: 'gb-1',
                                grandBouleControls: { ready: true, noteOn, noteOff, noteExpression: vi.fn() },
                            },
                        ],
                    }) as never
            );
            const track = midiTrack({
                clips: [midiClip()],
                devices: [{ id: 'gb-1', type: 'grand-boule' }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 127 }] },
                ccByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            // grand-boule velocityTransform divides by 127 → 1.0.
            expect(noteOn).toHaveBeenCalledWith(60, 1, expect.any(Number), 0);
            // A note carrying no channel resolves to the base channel on the
            // release as well as the attack. `toHaveBeenCalled()` alone was
            // what let the slot the channel goes in stay wrong here.
            expect(noteOff).toHaveBeenCalledWith(60, expect.any(Number), undefined, 0);
        });

        it('releases a grand-boule note on its member channel, not through the release-velocity slot', async () => {
            // Grand Boule is the one worklet synth whose `noteOff` reads a
            // release velocity in slot 3 and its member channel in slot 4;
            // Fermenter, Levain and Crumbs take the channel in slot 3. Calling
            // the shared three-argument form put the channel index where the
            // release dynamic goes and left the release unaddressed, so it
            // silenced every voice at that pitch. All four control types accept
            // three numbers, so nothing but this assertion sees it.
            const noteOn = vi.fn();
            const noteOff = vi.fn();
            vi.mocked(ensureTrackStrip).mockImplementation(
                () =>
                    ({
                        gainNode: {},
                        preFaderTap: { connect: vi.fn() },
                        deviceNodes: [
                            {
                                type: 'grand-boule',
                                deviceId: 'gb-1',
                                grandBouleControls: { ready: true, noteOn, noteOff, noteExpression: vi.fn() },
                            },
                        ],
                    }) as never
            );
            const track = midiTrack({
                clips: [midiClip()],
                devices: [{ id: 'gb-1', type: 'grand-boule' }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 127, channel: 3 }],
                },
                ccByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(noteOff).toHaveBeenCalledWith(60, expect.any(Number), undefined, 3);
        });

        it('routes through the default synth (scheduleNote) with MPE when a note carries expression', async () => {
            const track = midiTrack({ clips: [midiClip()] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 90, pressure: 64 }],
                },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleNote).toHaveBeenCalledTimes(1);
            // 8th arg is the mpe object.
            expect(vi.mocked(scheduleNote).mock.calls[0]![7]).toEqual({
                pressure: 64,
                slide: undefined,
                pitchBend: undefined,
            });
        });

        it('passes undefined MPE to the default synth for an unexpressed note', async () => {
            const track = midiTrack({ clips: [midiClip()] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 90 }] },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(vi.mocked(scheduleNote).mock.calls[0]![7]).toBeUndefined();
        });
    });
});
