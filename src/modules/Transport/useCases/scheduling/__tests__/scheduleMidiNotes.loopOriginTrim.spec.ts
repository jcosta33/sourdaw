import '../../../__tests__/scheduleMidiNotesMocks';

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { type Clip, trackStore } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { ensureTrackStrip, getCurrentTime } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { midiStore } from '#/modules/MIDI/stores';
import { projectClipMidiEvents, projectCommittedGroove } from '#/modules/MIDI/useCases';
import { scheduleNote } from '#/modules/Synth/useCases';
import { processYeastMidi } from '#/modules/Yeast/useCases';
import { resolveLoopAnchoredStartBeat } from '#/utils/clipLoopOrigin';

import {
    engineStub,
    midiClip,
    midiTrack,
    type MidiNote,
    realMidiUseCases,
    shouldPlayProbability,
} from '../../../__tests__/scheduleMidiNotesHarness';
import { defaultTransportState } from '../../../models/TransportState';
import { forgetStoredControllerEngagements } from '../../../services/storedControllerEngagement';
import { tempoMapStore } from '../../../stores/tempoMapStore';
import { timeSignatureMapStore } from '../../../stores/timeSignatureMapStore';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

/**
 * The loop anchor's pass-through into the live scheduler (#5198). The selector,
 * the per-note admission, and the projection each read `clip.loopOriginBeat`,
 * and all three must read the SAME anchor. What each case observes: the
 * positive-advance clip pins the conjunction only — its past-region row is one
 * every anchorless gate admits and only the three anchored sites together
 * drop, so a single-site detachment there leaves it silent all the same. The
 * negative-advance clip is the per-site oracle — its high row sits in
 * `[loopLength, loopLength - advance)`, which the anchored window admits and
 * every anchorless gate drops, so reverting the selector, the admission, or
 * the projection alone to the anchorless form silences audible material. The
 * Yeast case pins the same anchor on the rack path, whose candidates and
 * rack-owned notes never run the three per-note gates. The synth cases run
 * the real projection — the plain placement stand-in above never reads the
 * anchor.
 */
describe('scheduleMidiNotes carries the loop anchor through selection, admission, and projection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        forgetStoredControllerEngagements();
        (trackStore as { value: unknown }).value = { tracks: [] };
        (midiStore as { value: unknown }).value = null;
        (automationStore as { value: unknown }).value = null;
        (tempoMapStore as { value: unknown }).value = { changes: [] };
        (timeSignatureMapStore as { value: unknown }).value = { changes: [] };
        vi.mocked(resolveClipsWithComping).mockImplementation((_trackId, clips) =>
            clips.map((clip) => ({
                ...clip,
                regionStartBeat: clip.startBeat,
                regionEndBeat: clip.endBeat,
                sourceStartBeat: clip.startBeat,
            }))
        );
        // The real projection, as production dispatches it through the barrel.
        vi.mocked(projectClipMidiEvents).mockImplementation((input) => realMidiUseCases.projectClipMidiEvents(input));
        vi.mocked(processYeastMidi).mockImplementation((input) => Promise.resolve([...input.events]));
        vi.mocked(projectCommittedGroove).mockImplementation(({ events }) => events);
        engineStub.sampleRate = 48_000;
        vi.mocked(ensureTrackStrip).mockImplementation(
            (trackId) =>
                ({
                    gainNode: {},
                    preFaderTap: { connect: vi.fn() },
                    deviceNodes: engineStub.nodesFor(trackId),
                }) as never
        );
        shouldPlayProbability.mockImplementation(() => true);
        vi.mocked(getCurrentTime).mockReturnValue(0);
    });

    /**
     * The state a born-looped clip (start 0, anchor 0, loop 4) carries after a
     * start trim to 4: the head advanced to 4, the anchor kept at 0 (advance
     * 4), the offset wrapped to its phase 0, and the stored rows ridden by the
     * wrap's −4 so every relative keeps the raw advance's figure — the loop
     * head at −4, one row of source material a beat past the region end at
     * 0.5.
     */
    function anchoredTrimmedClip(): Clip {
        return {
            id: 'clip-1',
            type: 'midi',
            muted: false,
            startBeat: 4,
            endBeat: 12,
            gain: 1,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 0,
            midiOffsetBeats: 0,
        } as Clip;
    }

    const anchoredTrimmedNotes = () => [
        { id: 'n-loop-head', pitch: 60, startBeat: -4, duration: 1, velocity: 100 },
        { id: 'n-past-region', pitch: 72, startBeat: 0.5, duration: 0.25, velocity: 100 },
    ];

    it('sounds the trimmed-in loop head at its pass placement and stays silent past the region', async () => {
        // The anchored window [−4, 0) admits the head and the projection wraps
        // it onto the pass opening at beat 4 — the accumulated position, so the
        // note-on lands on the clock's now (0 s) and sounds a half-second beat.
        // The row at 0.5 reads outside that window — it is the source material
        // past the trimmed region. Every anchorless gate admits that row, so
        // this case holds only while all three sites stay anchored: a
        // single-site detachment leaves the row silent all the same, which is
        // exactly the redundancy the negative-advance case below breaks apart.
        const track = midiTrack({ clips: [anchoredTrimmedClip()] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = { notesByClipId: { 'clip-1': anchoredTrimmedNotes() } };

        await scheduleMidiNotes(4, 8, 4, new Set<string>(), [], defaultTransportState, 120);
        expect(vi.mocked(scheduleNote)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(scheduleNote).mock.calls[0]?.[2]).toBe(60);
        // The pass opening sits on the accumulated position, so the wrapped
        // head sounds immediately; a whole loop of silence here is the
        // pass-through lost.
        expect(vi.mocked(scheduleNote).mock.calls[0]?.[3]).toBe(0);
        expect(vi.mocked(scheduleNote).mock.calls[0]?.[4]).toBe(0.5);
    });

    it('sounds the row a negative advance lifts above the loop length, which every anchorless gate drops', async () => {
        // startBeat 2 under anchor 4 is a trim across the anchor: the advance
        // is −2 and the anchored window reads [2, 6). The row at relative 5
        // lives in `[loopLength, loopLength − advance)` — admitted by the
        // anchored window, dropped by the anchorless `relative < loopLength`
        // bound the selector's index, the per-note admission, and the
        // projection each fall back to. It must sound at its phase-1 slot in
        // both passes (beats 3 and 7, 0.5 s and 2.5 s on the clock anchored at
        // beat 2) beside the control row at relative 3 (beats 5 and 9), so
        // reverting any one of the three sites alone swaps the audible
        // material.
        const track = midiTrack({
            clips: [
                {
                    id: 'clip-1',
                    type: 'midi',
                    muted: false,
                    startBeat: 2,
                    endBeat: 10,
                    gain: 1,
                    loopEnabled: true,
                    loopLength: 4,
                    loopOriginBeat: 4,
                    midiOffsetBeats: 0,
                } as Clip,
            ],
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: {
                'clip-1': [
                    { id: 'n-in-window', pitch: 61, startBeat: 3, duration: 0.25, velocity: 100 },
                    { id: 'n-lifted', pitch: 72, startBeat: 5, duration: 0.25, velocity: 100 },
                ],
            },
        };

        await scheduleMidiNotes(2, 10, 2, new Set<string>(), [], defaultTransportState, 120);
        const voices = vi
            .mocked(scheduleNote)
            .mock.calls.map((call) => ({ pitch: call[2], time: call[3] }))
            .sort((left, right) => left.time - right.time || left.pitch - right.pitch);
        expect(voices).toEqual([
            { pitch: 72, time: 0.5 },
            { pitch: 61, time: 1.5 },
            { pitch: 72, time: 2.5 },
            { pitch: 61, time: 3.5 },
        ]);
    });

    it('keeps the past-region row silent on the Yeast rack path while the wrapped head sounds every pass', async () => {
        // The same anchored trim routed to a Yeast rack. Its notes never run
        // the three per-note gates — the selector preselects by scheduler
        // window and a rack-owned note is admitted on its owned beat — so
        // without the Yeast chains' own anchored membership the row at 0.5
        // voiced a noteOn at 4.5 and 8.5 that the synth twin above never
        // schedules. Both passes' windows sweep the clip: the wrapped head
        // sounds once per pass on the accumulated position, the past-region
        // row never does.
        const track = midiTrack({
            clips: [anchoredTrimmedClip()],
            devices: [{ id: 'yeast-rack', type: 'yeast' }],
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = { notesByClipId: { 'clip-1': anchoredTrimmedNotes() } };

        await scheduleMidiNotes(4, 8, 4, new Set<string>(), [], defaultTransportState, 120);
        await scheduleMidiNotes(8, 12, 8, new Set<string>(), [], defaultTransportState, 120);
        const voices = vi
            .mocked(scheduleNote)
            .mock.calls.map((call) => ({ pitch: call[2], time: call[3], duration: call[4] }))
            .sort((left, right) => left.time - right.time || left.pitch - right.pitch);
        expect(voices).toEqual([
            { pitch: 60, time: 0, duration: 0.5 },
            { pitch: 60, time: 0, duration: 0.5 },
        ]);
    });
});

/**
 * A looping clip cut off its loop grid — the right fragment of a split, or the
 * clip itself start-trimmed to the same beat — must play every pass the
 * uncut clip plays there: each note struck and held exactly as the source
 * strikes and holds it, and each chance note rolled on the occurrence the
 * source rolls it on. Both cut states carry the source's anchor (0) under a
 * head at 6, half a loop off the grid, so the source's pass seams fall at the
 * fragment's 8 and 12, not at its own head plus whole loops. The synth path
 * runs the real projection and the real probability roll; the comping double
 * stamps the anchored source start production's resolver stamps.
 */
describe('scheduleMidiNotes plays a looping clip cut off its loop grid on the source passes', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        forgetStoredControllerEngagements();
        (trackStore as { value: unknown }).value = { tracks: [] };
        (midiStore as { value: unknown }).value = null;
        (automationStore as { value: unknown }).value = null;
        (tempoMapStore as { value: unknown }).value = { changes: [] };
        (timeSignatureMapStore as { value: unknown }).value = { changes: [] };
        vi.mocked(resolveClipsWithComping).mockImplementation((_trackId, clips) =>
            clips.map((clip) => ({
                ...clip,
                regionStartBeat: clip.startBeat,
                regionEndBeat: clip.endBeat,
                sourceStartBeat: resolveLoopAnchoredStartBeat({
                    startBeat: clip.startBeat,
                    loopOriginBeat: clip.loopOriginBeat,
                    loopEnabled: clip.loopEnabled ?? false,
                }),
            }))
        );
        vi.mocked(projectClipMidiEvents).mockImplementation((input) => realMidiUseCases.projectClipMidiEvents(input));
        vi.mocked(processYeastMidi).mockImplementation((input) => Promise.resolve([...input.events]));
        vi.mocked(projectCommittedGroove).mockImplementation(({ events }) => events);
        engineStub.sampleRate = 48_000;
        vi.mocked(ensureTrackStrip).mockImplementation(
            (trackId) =>
                ({
                    gainNode: {},
                    preFaderTap: { connect: vi.fn() },
                    deviceNodes: engineStub.nodesFor(trackId),
                }) as never
        );
        shouldPlayProbability.mockImplementation(realMidiUseCases.shouldPlayMidiEvent);
        vi.mocked(getCurrentTime).mockReturnValue(0);
    });

    const PROBABILITY_SEED = 6;

    /**
     * The source's rows: one held inside the loop (1.5–2.5), one crossing the
     * loop seam (3.5–4.5, which the loop wraps onto the pass head), and a
     * 50% chance note at 1 whose rolls under seed 6 sound occurrences 1 and 2
     * and drop occurrence 3.
     */
    function sourceRows(): MidiNote[] {
        return [
            { id: 'n-held', pitch: 60, startBeat: 1.5, duration: 1, velocity: 100 },
            { id: 'n-seam', pitch: 64, startBeat: 3.5, duration: 1, velocity: 100 },
            { id: 'n-chance', pitch: 67, startBeat: 1, duration: 0.25, velocity: 100, probability: 50 },
        ] as MidiNote[];
    }

    function uncutClip(): Clip {
        return midiClip({ startBeat: 0, endBeat: 16, loopEnabled: true, loopLength: 4, loopOriginBeat: 0 });
    }

    /** What the split writer stores for the right fragment of a cut at 6: the source trimmed to 6, rows untouched. */
    function splitFragment(): Clip {
        return midiClip({
            startBeat: 6,
            endBeat: 16,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 0,
            midiOffsetBeats: 6,
        });
    }

    /** What a start trim to 6 stores: the offset wrapped to its phase 2, every row ridden by the wrap's −4. */
    function startTrimmedClip(): Clip {
        return midiClip({
            startBeat: 6,
            endBeat: 16,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 0,
            midiOffsetBeats: 2,
        });
    }

    function startTrimmedRows(): MidiNote[] {
        return sourceRows().map((row) => ({ ...row, startBeat: row.startBeat - 4 }));
    }

    /** The source with its head and anchor one loop later, over [4,20): its passes from 8 roll occurrences 1 and 2. */
    function sourceFromBeat4(): Clip {
        return midiClip({ startBeat: 4, endBeat: 20, loopEnabled: true, loopLength: 4, loopOriginBeat: 4 });
    }

    /**
     * That source with its head drawn back a loop to 0 while the anchor stays
     * at 4: the head's pass lies one pass ahead of the anchor's. Its rows sit
     * a loop later, so each row's phase in the anchored loop is the source's.
     */
    function headAheadOfAnchorClip(): Clip {
        return midiClip({ startBeat: 0, endBeat: 20, loopEnabled: true, loopLength: 4, loopOriginBeat: 4 });
    }

    function headAheadOfAnchorRows(): MidiNote[] {
        return sourceRows().map((row) => ({ ...row, startBeat: row.startBeat + 4 }));
    }

    type Voice = { pitch: number; beat: number; duration: number };

    /** Scheduler window edges cutting [8, 16) into widths repeating `widths`, the last cut at 16. */
    function windowEdges(widths: readonly number[]): number[] {
        const edges = [8];
        for (let index = 0; edges.at(-1)! < 16; index++) {
            edges.push(Math.min(16, edges.at(-1)! + widths[index % widths.length]!));
        }
        return edges;
    }

    const HALF_BEAT_WINDOWS = windowEdges([0.5]);

    /**
     * Every note-on the span [8, 16) strikes, in beats (the clock reads beat 0
     * at 0 s, 120 BPM), swept window by window between `edges`. Half-beat
     * windows sweep it as playback does: a window that narrow reads the loop
     * selectors' phase indexes rather than taking every row as a candidate.
     */
    async function voicesFor(
        clip: Clip,
        rows: MidiNote[],
        route: 'synth' | 'yeast' = 'synth',
        edges: readonly number[] = HALF_BEAT_WINDOWS
    ): Promise<Voice[]> {
        vi.mocked(scheduleNote).mockClear();
        shouldPlayProbability.mockClear();
        const devices = route === 'yeast' ? [{ id: 'yeast-rack', type: 'yeast' }] : [];
        (trackStore as { value: unknown }).value = { tracks: [midiTrack({ clips: [clip], devices })] };
        (midiStore as { value: unknown }).value = {
            probabilitySeed: PROBABILITY_SEED,
            notesByClipId: { [clip.id]: rows },
            ccByClipId: {},
            pitchBendByClipId: {},
        };
        for (let index = 1; index < edges.length; index++) {
            await scheduleMidiNotes(
                edges[index - 1]!,
                edges[index]!,
                0,
                new Set<string>(),
                [],
                defaultTransportState,
                120
            );
        }
        return vi
            .mocked(scheduleNote)
            .mock.calls.map((call) => ({ pitch: call[2], beat: call[3] * 2, duration: call[4] * 2 }))
            .sort((left, right) => left.beat - right.beat || left.pitch - right.pitch);
    }

    /** The occurrence each roll of the chance note was handed, in roll order. */
    function chanceOccurrences(): number[] {
        const chanceRolls = shouldPlayProbability.mock.calls.filter(([input]) => input.eventId === 'n-chance');
        return chanceRolls.map(([input]) => input.absoluteOccurrenceIndex);
    }

    const SOURCE_VOICES: Voice[] = [
        { pitch: 64, beat: 8, duration: 0.5 },
        { pitch: 67, beat: 9, duration: 0.25 },
        { pitch: 60, beat: 9.5, duration: 1 },
        { pitch: 64, beat: 11.5, duration: 0.5 },
        { pitch: 64, beat: 12, duration: 0.5 },
        { pitch: 60, beat: 13.5, duration: 1 },
        { pitch: 64, beat: 15.5, duration: 0.5 },
    ];

    it('pins the uncut source: the seam note re-strikes on each pass head, the held note never does', async () => {
        expect(await voicesFor(uncutClip(), sourceRows())).toEqual(SOURCE_VOICES);
        expect(chanceOccurrences()).toEqual([2, 3]);
    });

    it('strikes and holds every note of the split right fragment where the uncut source does', async () => {
        // The fragment's own head-plus-loop boundaries fall at 10 and 14: the
        // held note at 9.5 must not be cut and re-struck at 10, and the seam
        // note must re-strike at the source seams 8 and 12, not sustain over them.
        expect(await voicesFor(splitFragment(), sourceRows())).toEqual(SOURCE_VOICES);
    });

    it('rolls the split fragment chance note on the occurrence the uncut source rolls it on', async () => {
        await voicesFor(splitFragment(), sourceRows());
        expect(chanceOccurrences()).toEqual([2, 3]);
    });

    it('strikes and holds every note of the start-trimmed clip where the untrimmed source does', async () => {
        expect(await voicesFor(startTrimmedClip(), startTrimmedRows())).toEqual(SOURCE_VOICES);
    });

    it('rolls the start-trimmed chance note on the occurrence the untrimmed source rolls it on', async () => {
        await voicesFor(startTrimmedClip(), startTrimmedRows());
        expect(chanceOccurrences()).toEqual([2, 3]);
    });

    // The rack's output re-enters the same pass projection, so the Yeast route
    // strikes, cuts and rolls the source exactly as the synth route does; its
    // chance roll happens earlier, once per pass, as the rack's input is prepared.
    it('pins the uncut source on the Yeast rack route', async () => {
        expect(await voicesFor(uncutClip(), sourceRows(), 'yeast')).toEqual(SOURCE_VOICES);
    });

    // Live playback cuts the timeline into look-ahead windows of whatever
    // width the clock delivers; the notes a loop sounds cannot depend on where
    // those cuts fall, on either side of the seam or the pass head.
    it.each([
        { partition: 'one-loop windows', widths: [4] },
        { partition: 'irregular windows straddling the seams', widths: [0.3, 0.7, 0.13] },
    ])('sounds the uncut source on both routes alike under $partition', async ({ widths }) => {
        const edges = windowEdges(widths);
        expect(await voicesFor(uncutClip(), sourceRows(), 'synth', edges)).toEqual(SOURCE_VOICES);
        expect(await voicesFor(uncutClip(), sourceRows(), 'yeast', edges)).toEqual(SOURCE_VOICES);
    });

    it('sounds the split fragment on the Yeast rack route exactly as the uncut source', async () => {
        expect(await voicesFor(splitFragment(), sourceRows(), 'yeast')).toEqual(SOURCE_VOICES);
    });

    it('sounds the start-trimmed clip on the Yeast rack route exactly as the untrimmed source', async () => {
        expect(await voicesFor(startTrimmedClip(), startTrimmedRows(), 'yeast')).toEqual(SOURCE_VOICES);
    });

    // A head one pass ahead of the anchor counts that pass before the anchor's
    // occurrence 0, so the pass at 8 is the head's third but the anchor's second.
    const SOURCE_FROM_BEAT_4_VOICES: Voice[] = [
        ...SOURCE_VOICES.slice(0, 5),
        { pitch: 67, beat: 13, duration: 0.25 },
        ...SOURCE_VOICES.slice(5),
    ];

    it('pins the source anchored at 4: the chance note sounds on both passes from 8', async () => {
        expect(await voicesFor(sourceFromBeat4(), sourceRows())).toEqual(SOURCE_FROM_BEAT_4_VOICES);
        expect(chanceOccurrences()).toEqual([1, 2]);
    });

    it('rolls a clip whose head lies a pass ahead of its anchor on the anchored source occurrences', async () => {
        expect(await voicesFor(headAheadOfAnchorClip(), headAheadOfAnchorRows())).toEqual(SOURCE_FROM_BEAT_4_VOICES);
        expect(chanceOccurrences()).toEqual([1, 2]);
    });

    it('sounds a clip whose head lies a pass ahead of its anchor on the Yeast rack route as the anchored source', async () => {
        expect(await voicesFor(sourceFromBeat4(), sourceRows(), 'yeast')).toEqual(SOURCE_FROM_BEAT_4_VOICES);
        expect(await voicesFor(headAheadOfAnchorClip(), headAheadOfAnchorRows(), 'yeast')).toEqual(
            SOURCE_FROM_BEAT_4_VOICES
        );
    });
});
