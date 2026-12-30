import '../../../__tests__/scheduleMidiNotesMocks';

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { ensureTrackStrip, getDrumKitByIndex } from '#/modules/AudioEngine/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { projectClipMidiEvents, transposeForChordTrack } from '#/modules/MIDI/useCases';
import { getDrumKitDefByIndex, scheduleKitNote, scheduleNote } from '#/modules/Synth/useCases';
import { processYeastMidi } from '#/modules/Yeast/useCases';

import { midiClip, midiTrack, resetScheduleMidiNotesMocks } from '../../../__tests__/scheduleMidiNotesHarness';
import { defaultTransportState } from '../../../models/TransportState';
import { tempoMapStore } from '../../../stores/tempoMapStore';
import { scheduleFrozenTrack } from '../scheduleFrozenTrack';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

import type { SchedulerCancellation } from '../schedulerCancellation';

describe('scheduleMidiNotes', () => {
    beforeEach(resetScheduleMidiNotesMocks);

    describe('toaster child pad fallback (no canonical route)', () => {
        it('derives the pad from pitch when the child has no canonical pad index', async () => {
            const toasterNoteOn = vi.fn();
            // Parent has the toaster device + controls, but the child is NOT found
            // in the parentId scan (pad stays -1) → pitch-derived pad branch.
            const parent = midiTrack({
                id: 'toaster-parent',
                kind: 'folder',
                devices: [{ id: 'toaster', type: 'toaster' }],
            });
            const child = midiTrack({
                id: 'orphan-child',
                parentId: 'toaster-parent',
                clips: [midiClip()],
            });
            (trackStore as { value: unknown }).value = { tracks: [parent, child] };
            // pitch 60 → pad = 60-36 = 24 → 24>=24 && <=39 → pad=0 (fallback fold).
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 1, duration: 0.25, velocity: 100 }] },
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

            // The note reaches the toaster; pitch 60 yields pad 0 via the fold.
            expect(toasterNoteOn).toHaveBeenCalledWith(0, 100, 60, expect.any(Number));
        });
    });

    describe('early-exit and store-null branches', () => {
        it('treats a null tempo map as an empty changes list (?? [])', async () => {
            (tempoMapStore as { value: unknown }).value = null;
            const track = midiTrack({ clips: [midiClip()] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0.5, duration: 0.25, velocity: 100 }] },
            };

            // No throw — the nullish coalesce keeps beatToSamples on [] changes.
            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(vi.mocked(scheduleNote)).toHaveBeenCalledTimes(1);
        });

        it('halts the per-track loop when the cancellation token flips stale before a track', async () => {
            const trackA = midiTrack({ id: 'a', clips: [midiClip({ id: 'clip-a' })] });
            const trackB = midiTrack({ id: 'b', clips: [midiClip({ id: 'clip-b' })] });
            (trackStore as { value: unknown }).value = { tracks: [trackA, trackB] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-a': [{ id: 'n1', pitch: 60, startBeat: 0.5, duration: 0.25, velocity: 100 }],
                    'clip-b': [{ id: 'n2', pitch: 62, startBeat: 0.5, duration: 0.25, velocity: 100 }],
                },
            };
            // isCurrent returns true for track A's guard, bounded iteration,
            // note-loop guard, and note dispatch, then false at track B's guard.
            let calls = 0;
            const cancellation: SchedulerCancellation = {
                generation: 0,
                discontinuityEpoch: 0,
                isCurrent: () => ++calls <= 4,
                yeastRouteLineage: new Map(),
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120, cancellation);

            // Track A passes the guard (scheduled); the loop returns before B.
            expect(vi.mocked(scheduleNote)).toHaveBeenCalledTimes(1);
        });

        it('halts the per-note loop when the cancellation token flips stale mid-clip', async () => {
            const track = midiTrack({ clips: [midiClip()] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [
                        { id: 'n1', pitch: 60, startBeat: 0.5, duration: 0.25, velocity: 100 },
                        { id: 'n2', pitch: 62, startBeat: 1.5, duration: 0.25, velocity: 100 },
                    ],
                },
            };
            // isCurrent is true for the track and bounded-iteration guards, then
            // false at the first note-loop check.
            let calls = 0;
            const cancellation: SchedulerCancellation = {
                generation: 0,
                discontinuityEpoch: 0,
                isCurrent: () => ++calls <= 2,
                yeastRouteLineage: new Map(),
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120, cancellation);

            expect(vi.mocked(scheduleNote)).not.toHaveBeenCalled();
        });

        it('does not project loop notes after cancellation turns stale at the occurrence boundary', async () => {
            const track = midiTrack({
                clips: [midiClip({ endBeat: 128, loopEnabled: true, loopLength: 4 })],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': Array.from({ length: 100 }, (_, index) => ({
                        id: `off-window-${index}`,
                        pitch: 60,
                        startBeat: 2,
                        duration: 0.25,
                        velocity: 100,
                    })),
                },
            };
            let calls = 0;
            const cancellation: SchedulerCancellation = {
                generation: 0,
                discontinuityEpoch: 0,
                isCurrent: () => ++calls <= 2,
                yeastRouteLineage: new Map(),
            };

            await scheduleMidiNotes(64, 65, 64, new Set<string>(), [], defaultTransportState, 120, cancellation);

            expect(projectClipMidiEvents).not.toHaveBeenCalled();
        });

        it('skips a yeast track clip whose visual length collapses to zero (loopLength <= 0)', async () => {
            const track = midiTrack({
                devices: [{ id: 'yeast', type: 'yeast' }],
                clips: [midiClip({ startBeat: 2, endBeat: 2 })],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.25, velocity: 100 }] },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            // The collapsed clip yields no live-yeast iteration and no default synth call.
            expect(processYeastMidi).not.toHaveBeenCalled();
            expect(vi.mocked(scheduleNote)).not.toHaveBeenCalled();
        });

        it('skips a frozen track whose status is frozen but no buffer id is set', async () => {
            const track = midiTrack({
                clips: [midiClip()],
                freezeState: { status: 'frozen' },
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0.5, duration: 0.25, velocity: 100 }] },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            // No buffer id → not a real freeze; the frozen-schedule arm is skipped
            // and the clip flows through the normal synth path.
            expect(vi.mocked(scheduleFrozenTrack)).not.toHaveBeenCalled();
            expect(vi.mocked(scheduleNote)).toHaveBeenCalledTimes(1);
        });

        it('resolves toaster swing to 0 when every fallback in the chain is absent', async () => {
            const toasterNoteOn = vi.fn();
            const parent = midiTrack({
                id: 'toaster-parent',
                kind: 'folder',
                // automationMode absent; toasterStore null; parameterValues has no swing.
                devices: [{ id: 'toaster', type: 'toaster', parameterValues: {} }],
            });
            const child = midiTrack({ parentId: 'toaster-parent', clips: [midiClip()] });
            (trackStore as { value: unknown }).value = { tracks: [parent, child] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 36, startBeat: 1, duration: 0.25, velocity: 100 }] },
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

            // swingOffsetBeats falls through to 0; sampleFrame = round(time*sr) with no swing delta.
            expect(toasterNoteOn).toHaveBeenCalledTimes(1);
        });

        it('skips chord transposition when a drum kit owns the track', async () => {
            vi.mocked(getDrumKitDefByIndex).mockReturnValue(null);
            vi.mocked(getDrumKitByIndex).mockReturnValue({ id: 'kit-a', voices: [] } as never);
            const track = midiTrack({
                followChordTrack: true,
                clips: [midiClip()],
                devices: [{ id: 'dk', type: 'builtin-drum-kit', parameterValues: { kit: 0 } }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 38, startBeat: 0.5, duration: 0.25, velocity: 90 }] },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            // Drum kits keep raw pitch; the chord-transpose arm is short-circuited.
            expect(transposeForChordTrack).not.toHaveBeenCalled();
            expect(scheduleKitNote).toHaveBeenCalledTimes(1);
        });
    });
});
