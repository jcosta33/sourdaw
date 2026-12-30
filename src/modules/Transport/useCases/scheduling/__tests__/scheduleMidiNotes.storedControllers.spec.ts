import '../../../__tests__/scheduleMidiNotesMocks';

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { midiStore } from '#/modules/MIDI/stores';

import {
    BEAT_FRAMES,
    loadTrack,
    storedController,
    stripWith,
    useRealProjections,
} from '../../../__tests__/scheduleMidiNotesControllerHelpers';
import { midiClip, midiTrack, resetScheduleMidiNotesMocks } from '../../../__tests__/scheduleMidiNotesHarness';
import { defaultTransportState } from '../../../models/TransportState';
import { takeStoredControllerEngagements } from '../../../services/storedControllerEngagement';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

describe('scheduleMidiNotes', () => {
    beforeEach(resetScheduleMidiNotesMocks);

    // At 120 BPM and 48 kHz a beat is 24 000 frames, and the clock stands at
    // zero, so a stored move at beat N is posted at frame N * 24 000.
    describe('stored clip controllers', () => {
        it('keeps a selected completed pass pedal held across its inner repeat and lifts at the true end', async () => {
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
            const clip = midiClip({ endBeat: 8, loopEnabled: true, loopLength: 4 });
            const rows = {
                notes: { present: true as const, value: [] },
                controlChanges: {
                    present: true as const,
                    value: [storedController('press', 64, 127, 4), storedController('next-pass-lift', 64, 0, 8)],
                },
                pitchBends: { present: true as const, value: [] },
            };
            const source = {
                sourceClipId: 'clip-1',
                rows,
                sourceEntryBeat: 4,
                sourceEndBeat: 8,
                phaseHeadBeat: 0,
                passLengthBeats: 4,
            };
            const take = {
                id: 'take-1',
                clipId: 'clip-1',
                name: 'Second pass',
                startBeat: 0,
                endBeat: 4,
                selected: false,
                sourceOffsetBeats: 4,
                recordingPassIndex: 1,
                midiSource: source,
            };
            const previousLanes = takeLaneStore.value;
            takeLaneStore.set({
                lanes: [
                    {
                        id: 'lane',
                        trackId: 'track-1',
                        takes: [take],
                        activeCompRegions: [{ startBeat: 0, endBeat: 8, takeId: take.id }],
                    },
                ],
            });
            const actualArrangement = await vi.importActual<typeof import('#/modules/Arrangement/useCases')>(
                '#/modules/Arrangement/useCases'
            );
            const resolved = actualArrangement.resolveClipsWithComping('track-1', [clip]);
            takeLaneStore.set(previousLanes);
            expect(resolved[0]).toMatchObject({ startBeat: 0, endBeat: 8, midiTakeSource: source });
            vi.mocked(resolveClipsWithComping).mockReturnValue(resolved);
            (trackStore as { value: unknown }).value = {
                tracks: [midiTrack({ clips: [clip], devices: [{ id: 'gb-1', type: 'grand-boule' }] })],
            };
            (midiStore as { value: unknown }).value = { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} };

            await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(setSustain.mock.calls).toEqual([
                [1, 0, true],
                [1, 4 * BEAT_FRAMES, true],
                [0, 8 * BEAT_FRAMES, true],
            ]);
        });

        it('posts a Grand Boule sustain press and lift at their own frames, ahead of a note on the same frame', async () => {
            const posted: string[] = [];
            const setSustain = vi.fn((position: number, frame?: number) =>
                posted.push(`sustain ${position} @${String(frame)}`)
            );
            const noteOn = vi.fn((_note: number, _velocity: number, frame?: number) =>
                posted.push(`noteOn @${String(frame)}`)
            );
            stripWith({
                type: 'grand-boule',
                deviceId: 'gb-1',
                grandBouleControls: {
                    ready: true,
                    noteOn,
                    noteOff: vi.fn(),
                    noteExpression: vi.fn(),
                    setSustain,
                    setSostenuto: vi.fn(),
                    setUnaCorda: vi.fn(),
                },
            });
            loadTrack('grand-boule', 'gb-1', {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 1, duration: 0.5, velocity: 100 }] },
                ccByClipId: {
                    'clip-1': [storedController('down', 64, 127, 1), storedController('up', 64, 0, 2)],
                },
            });

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(setSustain).toHaveBeenCalledWith(1, BEAT_FRAMES, true);
            expect(setSustain).toHaveBeenCalledWith(0, 2 * BEAT_FRAMES, true);
            expect(posted.indexOf(`sustain 1 @${BEAT_FRAMES}`)).toBeGreaterThanOrEqual(0);
            expect(posted.indexOf(`sustain 1 @${BEAT_FRAMES}`)).toBeLessThan(posted.indexOf(`noteOn @${BEAT_FRAMES}`));
        });

        it('posts the stored sustain of a clip that has no note list, as a controller-only take stores it', async () => {
            const setSustain = vi.fn();
            const noteOn = vi.fn();
            stripWith({
                type: 'grand-boule',
                deviceId: 'gb-1',
                grandBouleControls: {
                    ready: true,
                    noteOn,
                    noteOff: vi.fn(),
                    noteExpression: vi.fn(),
                    setSustain,
                    setSostenuto: vi.fn(),
                    setUnaCorda: vi.fn(),
                },
            });
            loadTrack('grand-boule', 'gb-1', {
                notesByClipId: {},
                ccByClipId: {
                    'clip-1': [storedController('down', 64, 127, 1), storedController('up', 64, 0, 2)],
                },
            });

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(setSustain).toHaveBeenCalledWith(1, BEAT_FRAMES, true);
            expect(setSustain).toHaveBeenCalledWith(0, 2 * BEAT_FRAMES, true);
            expect(noteOn).not.toHaveBeenCalled();
        });

        it('maps sostenuto and una corda to latches at the 64 threshold', async () => {
            const setSostenuto = vi.fn();
            const setUnaCorda = vi.fn();
            stripWith({
                type: 'grand-boule',
                deviceId: 'gb-1',
                grandBouleControls: {
                    ready: true,
                    noteOn: vi.fn(),
                    noteOff: vi.fn(),
                    noteExpression: vi.fn(),
                    setSustain: vi.fn(),
                    setSostenuto,
                    setUnaCorda,
                },
            });
            loadTrack('grand-boule', 'gb-1', {
                notesByClipId: { 'clip-1': [] },
                ccByClipId: {
                    'clip-1': [
                        storedController('s-on', 66, 64, 1),
                        storedController('s-off', 66, 63, 2),
                        storedController('u-on', 67, 64, 1),
                        storedController('u-off', 67, 63, 2),
                    ],
                },
            });

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(setSostenuto).toHaveBeenNthCalledWith(1, true, BEAT_FRAMES, true);
            expect(setSostenuto).toHaveBeenNthCalledWith(2, false, 2 * BEAT_FRAMES, true);
            expect(setUnaCorda).toHaveBeenNthCalledWith(1, true, BEAT_FRAMES, true);
            expect(setUnaCorda).toHaveBeenNthCalledWith(2, false, 2 * BEAT_FRAMES, true);
        });

        it('posts every Levain controller as the raw wire byte at its frame', async () => {
            const handleCc = vi.fn();
            stripWith({
                type: 'levain',
                deviceId: 'levain-1',
                levainControls: { ready: true, noteOn: vi.fn(), noteOff: vi.fn(), noteExpression: vi.fn(), handleCc },
            });
            loadTrack('levain', 'levain-1', {
                notesByClipId: { 'clip-1': [] },
                ccByClipId: { 'clip-1': [storedController('wheel', 1, 64, 1)] },
            });

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(handleCc).toHaveBeenCalledExactlyOnceWith(1, 64, BEAT_FRAMES, true);
        });

        it('emits a move once across two consecutive scheduler windows', async () => {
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
            loadTrack('grand-boule', 'gb-1', {
                notesByClipId: { 'clip-1': [] },
                ccByClipId: { 'clip-1': [storedController('down', 64, 127, 1)] },
            });

            await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
            expect(setSustain).not.toHaveBeenCalled();
            await scheduleMidiNotes(1, 2, 1, new Set<string>(), [], defaultTransportState, 120);
            await scheduleMidiNotes(2, 3, 2, new Set<string>(), [], defaultTransportState, 120);

            expect(setSustain).toHaveBeenCalledExactlyOnceWith(1, expect.any(Number), true);
        });

        it('records a pedal left down for the stop to release, and none once it is lifted', async () => {
            stripWith({
                type: 'grand-boule',
                deviceId: 'gb-1',
                grandBouleControls: {
                    ready: true,
                    noteOn: vi.fn(),
                    noteOff: vi.fn(),
                    noteExpression: vi.fn(),
                    setSustain: vi.fn(),
                    setSostenuto: vi.fn(),
                    setUnaCorda: vi.fn(),
                },
            });
            loadTrack('grand-boule', 'gb-1', {
                notesByClipId: { 'clip-1': [] },
                ccByClipId: { 'clip-1': [storedController('down', 64, 127, 1)] },
            });

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(takeStoredControllerEngagements()).toEqual([
                { trackId: 'track-1', deviceId: 'gb-1', deviceType: 'grand-boule', controllers: new Set([64]) },
            ]);

            loadTrack('grand-boule', 'gb-1', {
                notesByClipId: { 'clip-1': [] },
                ccByClipId: { 'clip-1': [storedController('down', 64, 127, 1), storedController('up', 64, 0, 2)] },
            });

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(takeStoredControllerEngagements()).toEqual([]);
        });

        it('sends no controller to an instrument that does not honour one', async () => {
            const noteOn = vi.fn();
            stripWith({
                type: 'fermenter',
                deviceId: 'fer-1',
                fermenterControls: {
                    ready: true,
                    noteOn,
                    noteOff: vi.fn(),
                    noteExpression: vi.fn(),
                    setSustain: vi.fn(),
                },
            });
            loadTrack('fermenter', 'fer-1', {
                notesByClipId: { 'clip-1': [] },
                ccByClipId: { 'clip-1': [storedController('down', 64, 127, 1)] },
            });

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(takeStoredControllerEngagements()).toEqual([]);
        });
    });
});
