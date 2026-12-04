/**
 * A looping pass admits a note by where its strip's compensation makes it
 * sound, not by where it was written (#7303).
 *
 * The audio programme places a clip at its compensated time on the timeline
 * and the engine loops that timeline, so a clip shifted past the loop end is
 * not reached that pass and one shifted into the loop from before its start
 * is. Notes keep that same offset to their strip's clips. The projection
 * is the real one: the window is decided there, from the span the reader hands
 * it, and a stand-in would only restate the reader's own contract.
 *
 * A hosted instrument's stored controllers (#7297) ride the same notes list to
 * the engine, so they are moved and admitted by the same figure: a sustain
 * pedal that kept its written time would land a quarter second ahead of the
 * keys it holds.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type Track } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { midiStore } from '#/modules/MIDI/stores';

import {
    type OfflineClipControllerProjector,
    type OfflineMidiEventProjector,
} from '../../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { offlineMidiEventProjectorState } from '../../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { offlinePpqEndpointProjectorState } from '../../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { isMidiNoteEvent } from '../isMidiNoteEvent';
import { readLiveMidiProgramme } from '../readLiveMidiProgramme';

const SAMPLE_RATE = 48_000;
const DELAY_SECONDS = 0.25;
const LOOP = { startSeconds: 4, endSeconds: 8 };

const mocks = vi.hoisted(() => ({ delayByStripId: new Map<string, number>() }));

vi.mock('../../latencyCompensation/compensation/getCompensationDelay', () => ({
    getCompensationDelay: (stripId: string) => mocks.delayByStripId.get(stripId) ?? 0,
}));

/** One beat is one second here, so a note's beat is the second it is written at. */
const projectMidiEvents: OfflineMidiEventProjector = (input) => {
    if (input.phase === 'sequencer-groove') {
        return input.events;
    }
    const shift = input.iterationStartBeat - input.clipStartBeat;
    return input.events.map((event) => ({ ...event, startBeat: event.startBeat + input.clipStartBeat + shift }));
};

/** Every row on the beat it was written at: one clip pass from beat zero. */
const projectClipControllers: OfflineClipControllerProjector = (input) =>
    input.controlChanges.map((row) => ({ ...row, closesClip: false }));

const HOSTED_INSTANCE_ID = 'hosted-instance';

function strip(id: string, deviceType = 'fermenter'): Track {
    const externalInstanceId = deviceType === 'external-plugin' ? HOSTED_INSTANCE_ID : undefined;
    return {
        ...createTrack({ id, name: id, kind: 'midi', withoutDefaultDevice: true }),
        devices: [
            {
                id: `${id}-instrument`,
                name: deviceType,
                type: deviceType,
                bypassed: false,
                parameterValues: {},
                externalInstanceId,
            },
        ],
        clips: [
            {
                id: `${id}-clip`,
                name: `${id}-clip`,
                trackId: id,
                startBeat: 0,
                endBeat: 16,
                type: 'midi',
                fadeInBeats: 0,
                fadeOutBeats: 0,
                gain: 1,
                color: '#00ff00',
                locked: false,
                muted: false,
            },
        ],
    };
}

/** Notes at `onsets` and a sustain pedal move at each of `pedalBeats`. */
function writeNotes(trackId: string, onsets: readonly number[], pedalBeats: readonly number[] = []): void {
    midiStore.set({
        probabilitySeed: 3,
        notesByClipId: {
            [`${trackId}-clip`]: onsets.map((startBeat, index) => ({
                id: `n${index}`,
                pitch: 60 + index,
                startBeat,
                duration: 0.5,
                velocity: 100,
            })),
        },
        ccByClipId: {
            [`${trackId}-clip`]: pedalBeats.map((beat, index) => ({
                id: `cc${index}`,
                controller: 64,
                value: index,
                beat,
                channel: 0,
            })),
        },
        pitchBendByClipId: {},
    });
}

function onsetsOf(
    span: { startSeconds: number; endSeconds: number },
    delay: number,
    deviceType = 'fermenter'
): number[] {
    mocks.delayByStripId.set('lead', delay);
    const programme = readLiveMidiProgramme({
        stripTracks: [strip('lead', deviceType)],
        attachedInstanceIds: new Set([HOSTED_INSTANCE_ID]),
        carriedStripIds: new Set(['lead']),
        sampleRate: SAMPLE_RATE,
        span,
    });
    const notes = (programme.targets[0]?.events ?? []).filter(isMidiNoteEvent);
    return notes.filter((note) => note.isNoteOn).map((note) => note.time);
}

beforeEach(() => {
    mocks.delayByStripId.clear();
    offlinePpqEndpointProjectorState.project = ({ startPpq, endPpq, sampleRate }) => ({
        startSamples: startPpq * sampleRate,
        endSamples: endPpq * sampleRate,
        durationSamples: (endPpq - startPpq) * sampleRate,
        startSeconds: startPpq,
        endSeconds: endPpq,
        durationSeconds: endPpq - startPpq,
    });
    offlineMidiEventProjectorState.createProjector = () => projectMidiEvents;
    offlineMidiEventProjectorState.selectProbability = () => true;
    offlineMidiEventProjectorState.projectClipControllers = projectClipControllers;
});

afterEach(() => {
    offlinePpqEndpointProjectorState.project = null;
    offlineMidiEventProjectorState.createProjector = null;
    offlineMidiEventProjectorState.selectProbability = null;
    offlineMidiEventProjectorState.projectClipControllers = null;
});

describe('readLiveMidiProgramme over a looping pass', () => {
    it('leaves out a note the compensation moves past the loop end, as its strip’s clips are left out', () => {
        writeNotes('lead', [5, 7.9]);

        expect(onsetsOf(LOOP, DELAY_SECONDS)).toEqual([5 + DELAY_SECONDS]);
    });

    it('keeps a note that still ends its cycle inside the loop once shifted', () => {
        writeNotes('lead', [7.7]);

        expect(onsetsOf(LOOP, DELAY_SECONDS)).toEqual([7.7 + DELAY_SECONDS]);
    });

    it('brings in a note written just before the loop start that the compensation lands inside it', () => {
        writeNotes('lead', [3.7, 3.9]);

        expect(onsetsOf(LOOP, DELAY_SECONDS)).toEqual([3.9 + DELAY_SECONDS]);
    });

    it('admits from a seek position before the loop by the shifted time too', () => {
        writeNotes('lead', [1.7, 1.9, 5]);

        expect(onsetsOf({ startSeconds: 2, endSeconds: 8 }, DELAY_SECONDS)).toEqual([
            1.9 + DELAY_SECONDS,
            5 + DELAY_SECONDS,
        ]);
    });

    it('windows an uncompensated strip on its written times', () => {
        writeNotes('lead', [3.9, 5, 7.9, 8.1]);

        expect(onsetsOf(LOOP, 0)).toEqual([5, 7.9]);
    });

    // A drum machine is struck and takes no release, so its notes are admitted by a second path
    // (`strikesForSpan`) that has to answer to the same shifted span.
    it('windows the strikes of a strip that takes no release on their compensated time', () => {
        writeNotes('lead', [3.7, 3.9, 5, 7.9]);

        expect(onsetsOf(LOOP, DELAY_SECONDS, 'toaster')).toEqual([3.9 + DELAY_SECONDS, 5 + DELAY_SECONDS]);
    });

    it('moves and windows a hosted instrument’s stored controllers by the compensation its notes take', () => {
        writeNotes('lead', [5], [3.7, 3.9, 5, 7.9]);
        mocks.delayByStripId.set('lead', DELAY_SECONDS);

        const programme = readLiveMidiProgramme({
            stripTracks: [strip('lead', 'external-plugin')],
            attachedInstanceIds: new Set([HOSTED_INSTANCE_ID]),
            carriedStripIds: new Set(['lead']),
            sampleRate: SAMPLE_RATE,
            span: LOOP,
        });

        expect(
            (programme.targets[0]?.events ?? []).map((event) => [isMidiNoteEvent(event) ? 'note' : 'cc', event.time])
        ).toEqual([
            ['cc', 3.9 + DELAY_SECONDS],
            ['cc', 5 + DELAY_SECONDS],
            ['note', 5 + DELAY_SECONDS],
            ['note', 5.5 + DELAY_SECONDS],
        ]);
    });
});
