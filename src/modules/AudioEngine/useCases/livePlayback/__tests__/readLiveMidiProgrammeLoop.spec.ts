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

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { type Track } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { decodeRegisteredParameterState, projectChasedRegisteredParameters } from '#/modules/MIDI/useCases';

import {
    type AudioGraphApplyResult,
    type AudioGraphCommandBatch,
    type AudioGraphScheduledMidiEvent,
} from '../../../models/AudioGraphBackend';
import { registeredParameterChase } from '../../../ports/registeredParameterChase';
import {
    type OfflineClipControllerProjector,
    type OfflineMidiEventProjector,
} from '../../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { offlineMidiEventProjectorState } from '../../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { offlinePpqEndpointProjectorState } from '../../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { armNativeLiveMidiWriter } from '../armNativeLiveMidiWriter';
import { disarmNativeLiveMidiWriter } from '../disarmNativeLiveMidiWriter';
import { isMidiNoteEvent } from '../isMidiNoteEvent';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { nativeLiveMidiWriter } from '../nativeLiveMidiWriterState';
import { pumpNativeLiveMidiWriter } from '../pumpNativeLiveMidiWriter';
import { readLiveMidiProgramme } from '../readLiveMidiProgramme';
import { rearmNativeLiveMidiWriterInPlace } from '../rearmNativeLiveMidiWriterInPlace';

registerDeviceEnginePorts();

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
    registeredParameterChase.fill(projectChasedRegisteredParameters);
});

afterEach(() => {
    offlinePpqEndpointProjectorState.project = null;
    offlineMidiEventProjectorState.createProjector = null;
    offlineMidiEventProjectorState.selectProbability = null;
    offlineMidiEventProjectorState.projectClipControllers = null;
});

describe('readLiveMidiProgramme over a looping pass', () => {
    it('keeps a note that still ends its cycle inside the loop once shifted', () => {
        writeNotes('lead', [7.7]);

        expect(onsetsOf(LOOP, DELAY_SECONDS)).toEqual([7.7 + DELAY_SECONDS]);
    });

    it('admits from a seek position before the loop by the shifted time too', () => {
        writeNotes('lead', [1.7, 1.9, 5]);

        expect(onsetsOf({ startSeconds: 2, endSeconds: 8 }, DELAY_SECONDS)).toEqual([
            1.9 + DELAY_SECONDS,
            5 + DELAY_SECONDS,
        ]);
    });

    // A span of straight playback is half open on the frames the notes sound on: the note
    // that sounds on its first frame is admitted, the one that sounds on its end frame is not.
    it('admits a compensated note sounding on the span’s first frame and not one sounding on its end frame', () => {
        writeNotes('lead', [1.75, 7.75]);

        expect(onsetsOf({ startSeconds: 2, endSeconds: 8 }, DELAY_SECONDS)).toEqual([2]);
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

/**
 * Compensation across a loop seam (#7444): each pass delivers the loop's own
 * material delayed by the strip's figure. What the delay pushes past the loop
 * end lands at the next pass's start, and what it carries in from before the
 * loop start sounds only on the pass the transport enters from before it.
 */
describe('compensated material across a loop seam', () => {
    const REGION = { ...LOOP, enabled: true };
    const ENTRY_LEAD_IN = { startSeconds: 3, endSeconds: LOOP.endSeconds };
    const PLAYHEAD_STEP_SECONDS = 0.125;
    const APPLIED: AudioGraphApplyResult = {
        acceptance: 'accepted',
        application: 'applied',
        runtimeRevision: 1,
        reports: [],
    };

    function frameOf(seconds: number): number {
        return Math.round(seconds * SAMPLE_RATE);
    }

    function identity(event: AudioGraphScheduledMidiEvent): string {
        if (!isMidiNoteEvent(event)) {
            return `${frameOf(event.time)}:${event.message.kind}`;
        }
        return `${frameOf(event.time)}:${event.note}:${event.isNoteOn ? 'on' : 'off'}`;
    }

    /** Each event with the passes it belongs to, as the reader hands them to the writer. */
    function placementsOf(span: { startSeconds: number; endSeconds: number }, delay: number): string[] {
        mocks.delayByStripId.set('lead', delay);
        const programme = readLiveMidiProgramme({
            stripTracks: [strip('lead')],
            attachedInstanceIds: new Set(),
            carriedStripIds: new Set(['lead']),
            sampleRate: SAMPLE_RATE,
            span,
            loopRegion: LOOP,
        });
        const target = programme.targets[0];
        if (!target) {
            return [];
        }
        return target.events.map((event, index) => `${identity(event)}:${target.passScopes[index] ?? 'unscoped'}`);
    }

    /**
     * A store with the engine's persistence: entries are addressed by frame,
     * survive every pass until a clear names their frame, and a render
     * delivers the entries its frames cover.
     */
    function engineStore(): { render: (from: number, to: number) => string[] } {
        let stored: AudioGraphScheduledMidiEvent[] = [];
        nativeLiveGraphSession.backend = {
            backendId: 'loop-seam-compensation-spec',
            apply: (batch: AudioGraphCommandBatch) => {
                for (const command of batch.commands) {
                    if (command.kind === 'clear-midi') {
                        const to = command.toTime === null ? Infinity : frameOf(command.toTime);
                        stored = stored.filter(
                            (event) => frameOf(event.time) < frameOf(command.fromTime) || frameOf(event.time) >= to
                        );
                    }
                    if (command.kind === 'schedule-midi') {
                        stored = [...stored, ...command.notes].sort((left, right) => left.time - right.time);
                    }
                }
                return Promise.resolve(APPLIED);
            },
            dispose: () => undefined,
        };
        return {
            render: (from, to) =>
                stored
                    .filter((event) => frameOf(event.time) >= frameOf(from) && frameOf(event.time) < frameOf(to))
                    .map(identity),
        };
    }

    /** The note-ons each pass sounds, entering at `entrySeconds` and pumping the writer as the engine plays. */
    async function noteOnsByPass(entrySeconds: number, delay: number, passes: number): Promise<string[][]> {
        mocks.delayByStripId.set('lead', delay);
        nativeLiveGraphSession.loopRegion = REGION;
        nativeLiveGraphSession.loopEnabled = true;
        const store = engineStore();
        await armNativeLiveMidiWriter({
            stripTracks: [strip('lead')],
            attachedInstanceIds: new Set(),
            carriedStripIds: new Set(['lead']),
            sampleRate: SAMPLE_RATE,
            positionSeconds: entrySeconds,
        });
        const heard: string[][] = [[]];
        let position = entrySeconds;
        while (heard.length <= passes) {
            const next = Math.min(position + PLAYHEAD_STEP_SECONDS, LOOP.endSeconds);
            heard.at(-1)?.push(...store.render(position, next).filter((entry) => entry.endsWith(':on')));
            position = next >= LOOP.endSeconds ? LOOP.startSeconds : next;
            if (next >= LOOP.endSeconds) {
                heard.push([]);
            }
            await pumpNativeLiveMidiWriter({
                positionSeconds: position,
                loopWraps: heard.length - 1,
                writerEpoch: nativeLiveMidiWriter.epoch,
            });
        }
        return heard.slice(0, passes);
    }

    function on(seconds: number, pitch: number): string {
        return `${frameOf(seconds)}:${pitch}:on`;
    }

    beforeEach(() => {
        disarmNativeLiveMidiWriter();
        nativeLiveGraphSession.rolling = true;
        nativeLiveGraphSession.pending = Promise.resolve();
        nativeLiveGraphSession.nativeChainByStripId = new Map();
        nativeLiveGraphSession.compensationDelaysByStripId = new Map();
    });

    afterEach(() => {
        disarmNativeLiveMidiWriter();
        nativeLiveGraphSession.backend = null;
        nativeLiveGraphSession.loopRegion = null;
        nativeLiveGraphSession.loopEnabled = false;
    });

    it('wraps a note the compensation moves past the loop end, release and all, to the next pass’s start', () => {
        writeNotes('lead', [5, 7.9]);

        expect(placementsOf(LOOP, DELAY_SECONDS)).toEqual([
            `${frameOf(4.15)}:61:on:later-passes`,
            `${frameOf(4.65)}:61:off:later-passes`,
            `${frameOf(5.25)}:60:on:every-pass`,
            `${frameOf(5.75)}:60:off:every-pass`,
        ]);
    });

    it('folds a delay longer than the loop onto the pass grid by the loop’s whole length', () => {
        writeNotes('lead', [7.9]);

        expect(placementsOf(LOOP, 5)).toEqual([
            `${frameOf(4.9)}:60:on:later-passes`,
            `${frameOf(5.4)}:60:off:later-passes`,
        ]);
    });

    // A loop end between two frames rounds down to the frame the delayed note lands
    // on: that frame is the loop end's own, so it is past the loop although its
    // seconds, a third of a frame under the loop end's, are not.
    it('takes a note whose delayed frame is the loop end’s frame as past the loop, though its seconds fall short', () => {
        writeNotes('lead', [7.75]);
        mocks.delayByStripId.set('lead', DELAY_SECONDS);
        const loopRegion = { startSeconds: LOOP.startSeconds, endSeconds: LOOP.endSeconds + 0.3 / SAMPLE_RATE };

        const programme = readLiveMidiProgramme({
            stripTracks: [strip('lead')],
            attachedInstanceIds: new Set(),
            carriedStripIds: new Set(['lead']),
            sampleRate: SAMPLE_RATE,
            span: LOOP,
            loopRegion,
        });
        const target = programme.targets[0];

        expect(frameOf(loopRegion.endSeconds)).toBe(frameOf(7.75 + DELAY_SECONDS));
        expect(
            target?.events.map((event, index) => `${identity(event)}:${target.passScopes[index] ?? 'unscoped'}`)
        ).toEqual([`${frameOf(4)}:60:on:later-passes`, `${frameOf(4.5)}:60:off:later-passes`]);
    });

    it('wraps a hosted instrument’s controller the compensation moves past the loop end, ahead of a strike it meets', () => {
        writeNotes('lead', [5], [5, 7.9]);
        mocks.delayByStripId.set('lead', DELAY_SECONDS);

        const programme = readLiveMidiProgramme({
            stripTracks: [strip('lead', 'external-plugin')],
            attachedInstanceIds: new Set([HOSTED_INSTANCE_ID]),
            carriedStripIds: new Set(['lead']),
            sampleRate: SAMPLE_RATE,
            span: LOOP,
            loopRegion: LOOP,
        });
        const target = programme.targets[0];

        expect(
            target?.events.map((event, index) => `${identity(event)}:${target.passScopes[index] ?? 'unscoped'}`)
        ).toEqual([
            `${frameOf(4.15)}:control-change:later-passes`,
            `${frameOf(5.25)}:control-change:every-pass`,
            `${frameOf(5.25)}:60:on:every-pass`,
            `${frameOf(5.75)}:60:off:every-pass`,
        ]);
    });

    it('ends a wrapped note one frame before the loop’s own strike of its key, as the projection ends an overlap', () => {
        midiStore.set({
            probabilitySeed: 3,
            notesByClipId: {
                'lead-clip': [
                    { id: 'n0', pitch: 62, startBeat: 4.05, duration: 0.5, velocity: 100 },
                    { id: 'n1', pitch: 62, startBeat: 7.9, duration: 0.5, velocity: 100 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });

        expect(placementsOf(LOOP, DELAY_SECONDS)).toEqual([
            `${frameOf(4.15)}:62:on:later-passes`,
            `${frameOf(4.3) - 1}:62:off:later-passes`,
            `${frameOf(4.3)}:62:on:every-pass`,
            `${frameOf(4.8)}:62:off:every-pass`,
        ]);
    });

    it('lets a wrapped note ring through the loop’s strike of the same pitch on another channel', () => {
        midiStore.set({
            probabilitySeed: 3,
            notesByClipId: {
                'lead-clip': [
                    { id: 'n0', pitch: 62, startBeat: 4.05, duration: 0.5, velocity: 100, channel: 1 },
                    { id: 'n1', pitch: 62, startBeat: 7.9, duration: 0.5, velocity: 100, channel: 0 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });

        expect(placementsOf(LOOP, DELAY_SECONDS)).toEqual([
            `${frameOf(4.15)}:62:on:later-passes`,
            `${frameOf(4.3)}:62:on:every-pass`,
            `${frameOf(4.65)}:62:off:later-passes`,
            `${frameOf(4.8)}:62:off:every-pass`,
        ]);
    });

    it('keeps a wrapped note alive for a frame when the loop’s own strike of its key lands one frame after it', () => {
        const delayFrames = 10;
        const loopEndFrame = frameOf(LOOP.endSeconds);
        const loopStartFrame = frameOf(LOOP.startSeconds);
        midiStore.set({
            probabilitySeed: 3,
            notesByClipId: {
                'lead-clip': [
                    { id: 'n0', pitch: 62, startBeat: (loopEndFrame - 1) / SAMPLE_RATE, duration: 0.5, velocity: 100 },
                    { id: 'n1', pitch: 62, startBeat: loopStartFrame / SAMPLE_RATE, duration: 0.5, velocity: 100 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });

        const wrappedStrike = loopStartFrame + delayFrames - 1;
        const loopStrike = wrappedStrike + 1;

        expect(placementsOf(LOOP, delayFrames / SAMPLE_RATE)).toEqual([
            `${wrappedStrike}:62:on:later-passes`,
            `${loopStrike}:62:off:later-passes`,
            `${loopStrike}:62:on:every-pass`,
            `${loopStrike + frameOf(0.5)}:62:off:every-pass`,
        ]);
    });

    it('brings in a note written before the loop start only for the pass entered from before it', () => {
        writeNotes('lead', [3.7, 3.9]);

        expect(placementsOf(ENTRY_LEAD_IN, DELAY_SECONDS)).toEqual([
            `${frameOf(3.95)}:60:on:entry-pass`,
            `${frameOf(4.15)}:61:on:entry-pass`,
            `${frameOf(4.45)}:60:off:entry-pass`,
            `${frameOf(4.65)}:61:off:entry-pass`,
        ]);
        expect(placementsOf(LOOP, DELAY_SECONDS)).toEqual([]);
    });

    it('places an uncompensated strip on its written times, every pass alike', () => {
        writeNotes('lead', [3.9, 5, 7.9, 8.1]);

        expect(placementsOf(LOOP, 0)).toEqual([
            `${frameOf(5)}:61:on:every-pass`,
            `${frameOf(5.5)}:61:off:every-pass`,
            `${frameOf(7.9)}:62:on:every-pass`,
            `${frameOf(8.4)}:62:off:every-pass`,
        ]);
    });

    it('sounds the pre-loop note on the entry pass and the wrapped tail on every pass after it', async () => {
        writeNotes('lead', [3.9, 5, 7.9]);

        expect(await noteOnsByPass(3, DELAY_SECONDS, 3)).toEqual([
            [on(4.15, 60), on(5.25, 61)],
            [on(4.15, 62), on(5.25, 61)],
            [on(4.15, 62), on(5.25, 61)],
        ]);
    });

    it('starts the wrapped tail on the second pass when the transport enters inside the loop', async () => {
        writeNotes('lead', [3.9, 5, 7.9]);

        expect(await noteOnsByPass(5, DELAY_SECONDS, 3)).toEqual([
            [on(5.25, 61)],
            [on(4.15, 62), on(5.25, 61)],
            [on(4.15, 62), on(5.25, 61)],
        ]);
    });

    it('changes nothing for a strip with no compensation', async () => {
        writeNotes('lead', [3.9, 5, 7.9]);

        expect(await noteOnsByPass(3, 0, 3)).toEqual([
            [on(3.9, 60), on(5, 61), on(7.9, 62)],
            [on(5, 61), on(7.9, 62)],
            [on(5, 61), on(7.9, 62)],
        ]);
    });

    async function renderPassSegment(
        store: { render: (from: number, to: number) => string[] },
        fromSeconds: number,
        loopWraps: number,
        region: { startSeconds: number; endSeconds: number } = LOOP
    ): Promise<string[]> {
        const heard: string[] = [];
        let position = fromSeconds;
        while (position < region.endSeconds) {
            const next = Math.min(position + PLAYHEAD_STEP_SECONDS, region.endSeconds);
            heard.push(...store.render(position, next).filter((entry) => entry.endsWith(':on')));
            position = next;
            if (next < region.endSeconds) {
                await pumpNativeLiveMidiWriter({
                    positionSeconds: position,
                    loopWraps,
                    writerEpoch: nativeLiveMidiWriter.epoch,
                });
            }
        }
        return heard;
    }

    async function startLoopAt(entrySeconds: number, delay: number) {
        mocks.delayByStripId.set('lead', delay);
        nativeLiveGraphSession.loopRegion = REGION;
        nativeLiveGraphSession.loopEnabled = true;
        const store = engineStore();
        await armNativeLiveMidiWriter({
            stripTracks: [strip('lead')],
            attachedInstanceIds: new Set(),
            carriedStripIds: new Set(['lead']),
            sampleRate: SAMPLE_RATE,
            positionSeconds: entrySeconds,
        });
        return store;
    }

    it('sounds the wrapped tail on pass 3 when re-armed in place with explicit loopWraps', async () => {
        writeNotes('lead', [3.9, 5, 7.9]);
        const store = await startLoopAt(3, DELAY_SECONDS);

        await renderPassSegment(store, 3, 0);
        await pumpNativeLiveMidiWriter({
            positionSeconds: LOOP.startSeconds,
            loopWraps: 1,
            writerEpoch: nativeLiveMidiWriter.epoch,
        });
        await renderPassSegment(store, LOOP.startSeconds, 1);
        await pumpNativeLiveMidiWriter({
            positionSeconds: LOOP.startSeconds,
            loopWraps: 2,
            writerEpoch: nativeLiveMidiWriter.epoch,
        });

        await rearmNativeLiveMidiWriterInPlace({
            positionSeconds: 4.05,
            loopWraps: 2,
        });

        expect(await renderPassSegment(store, 4.05, 2)).toEqual([on(4.15, 62), on(5.25, 61)]);
    });

    it('sounds the wrapped tail on pass 3 when re-armed in place using the last observed loopWraps', async () => {
        writeNotes('lead', [3.9, 5, 7.9]);
        const store = await startLoopAt(3, DELAY_SECONDS);

        await renderPassSegment(store, 3, 0);
        await pumpNativeLiveMidiWriter({
            positionSeconds: LOOP.startSeconds,
            loopWraps: 1,
            writerEpoch: nativeLiveMidiWriter.epoch,
        });
        await renderPassSegment(store, LOOP.startSeconds, 1);
        // Pump at loop start on pass 3: emits 0 commands when the loop is already resident,
        // so only observedLoopWraps records that wrap 2 was reached.
        await pumpNativeLiveMidiWriter({
            positionSeconds: LOOP.startSeconds,
            loopWraps: 2,
            writerEpoch: nativeLiveMidiWriter.epoch,
        });

        await rearmNativeLiveMidiWriterInPlace({ positionSeconds: 4.05 });

        expect(await renderPassSegment(store, 4.05, 2)).toEqual([on(4.15, 62), on(5.25, 61)]);
    });

    it('still suppresses the wrapped tail until pass 2 when re-armed during the entry pass', async () => {
        writeNotes('lead', [3.9, 5, 7.9]);
        const store = await startLoopAt(3, DELAY_SECONDS);

        await pumpNativeLiveMidiWriter({
            positionSeconds: 4.0,
            loopWraps: 0,
            writerEpoch: nativeLiveMidiWriter.epoch,
        });
        await rearmNativeLiveMidiWriterInPlace({
            positionSeconds: 4.05,
            loopWraps: 0,
        });

        const pass1 = await renderPassSegment(store, 4.05, 0);
        await pumpNativeLiveMidiWriter({
            positionSeconds: LOOP.startSeconds,
            loopWraps: 1,
            writerEpoch: nativeLiveMidiWriter.epoch,
        });
        const pass2 = await renderPassSegment(store, LOOP.startSeconds, 1);

        expect(pass1).toEqual([on(5.25, 61)]);
        expect(pass2).toEqual([on(4.15, 62), on(5.25, 61)]);
    });

    it('starts a fresh entry pass when re-armed with seek: true after earlier wraps', async () => {
        writeNotes('lead', [3.9, 5, 7.9]);
        const store = await startLoopAt(3, DELAY_SECONDS);

        await renderPassSegment(store, 3, 0);
        await pumpNativeLiveMidiWriter({
            positionSeconds: LOOP.startSeconds,
            loopWraps: 1,
            writerEpoch: nativeLiveMidiWriter.epoch,
        });
        await renderPassSegment(store, LOOP.startSeconds, 1);
        await pumpNativeLiveMidiWriter({
            positionSeconds: LOOP.startSeconds,
            loopWraps: 2,
            writerEpoch: nativeLiveMidiWriter.epoch,
        });

        await rearmNativeLiveMidiWriterInPlace({
            positionSeconds: 4.05,
            seek: true,
        });
        expect(await renderPassSegment(store, 4.05, 2)).toEqual([on(5.25, 61)]);

        await rearmNativeLiveMidiWriterInPlace({
            positionSeconds: 3,
            seek: true,
        });
        expect(await renderPassSegment(store, 3, 2)).toEqual([on(4.15, 60), on(5.25, 61)]);
    });

    it('starts a fresh entry pass when the loop region changes while rolling', async () => {
        writeNotes('lead', [3.9, 5, 7.9]);
        const store = await startLoopAt(3, DELAY_SECONDS);

        await renderPassSegment(store, 3, 0);
        await pumpNativeLiveMidiWriter({
            positionSeconds: LOOP.startSeconds,
            loopWraps: 1,
            writerEpoch: nativeLiveMidiWriter.epoch,
        });
        await renderPassSegment(store, LOOP.startSeconds, 1);
        await pumpNativeLiveMidiWriter({
            positionSeconds: LOOP.startSeconds,
            loopWraps: 2,
            writerEpoch: nativeLiveMidiWriter.epoch,
        });

        const nextRegion = { startSeconds: 3, endSeconds: 8, enabled: true };
        nativeLiveGraphSession.loopRegion = nextRegion;
        await rearmNativeLiveMidiWriterInPlace({
            positionSeconds: 3.05,
            loopWraps: 2,
        });

        // Under loop 3..8, note 62 (7.9 + 0.25 = 8.15) wraps to 3.15:later-passes and must stay silent
        // on the new region's entry pass.
        expect(await renderPassSegment(store, 3.05, 2, nextRegion)).toEqual([on(4.15, 60), on(5.25, 61)]);
    });

    it('places lead-in overshoot onto post-entry-pass across single-lap, exact boundary, and multi-lap delays', () => {
        writeNotes('lead', [3.9]);
        expect(placementsOf(ENTRY_LEAD_IN, 4.25)).toEqual([
            `${frameOf(4.15)}:60:on:post-entry-pass`,
            `${frameOf(4.65)}:60:off:post-entry-pass`,
        ]);

        writeNotes('lead', [3.75]);
        expect(placementsOf(ENTRY_LEAD_IN, 4.25)).toEqual([
            `${frameOf(4)}:60:on:post-entry-pass`,
            `${frameOf(4.5)}:60:off:post-entry-pass`,
        ]);

        writeNotes('lead', [3.9]);
        expect(placementsOf(ENTRY_LEAD_IN, 8.25)).toEqual([
            `${frameOf(4.15)}:60:on:post-entry-pass`,
            `${frameOf(4.65)}:60:off:post-entry-pass`,
        ]);
    });

    it('sounds lead-in overshoot once on pass 2 and never on pass 1, 3, or 4', async () => {
        writeNotes('lead', [3.9, 5, 7.9]);

        expect(await noteOnsByPass(3, 4.25, 4)).toEqual([
            [],
            [on(4.15, 60), on(4.15, 62), on(5.25, 61)],
            [on(4.15, 62), on(5.25, 61)],
            [on(4.15, 62), on(5.25, 61)],
        ]);
    });

    it('trims a post-entry-pass note one frame before a later-passes strike of the same key, leaving other channels ringing', () => {
        midiStore.set({
            probabilitySeed: 3,
            notesByClipId: {
                'lead-clip': [
                    { id: 'n0', pitch: 62, startBeat: 3.75, duration: 0.5, velocity: 100, channel: 0 },
                    { id: 'n1', pitch: 62, startBeat: 7.9, duration: 0.5, velocity: 100, channel: 0 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });

        expect(placementsOf(ENTRY_LEAD_IN, 4.25)).toEqual([
            `${frameOf(4)}:62:on:post-entry-pass`,
            `${frameOf(4.15) - 1}:62:off:post-entry-pass`,
            `${frameOf(4.15)}:62:on:later-passes`,
            `${frameOf(4.65)}:62:off:later-passes`,
        ]);

        midiStore.set({
            probabilitySeed: 3,
            notesByClipId: {
                'lead-clip': [
                    { id: 'n0', pitch: 62, startBeat: 3.75, duration: 0.5, velocity: 100, channel: 1 },
                    { id: 'n1', pitch: 62, startBeat: 7.9, duration: 0.5, velocity: 100, channel: 0 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });

        expect(placementsOf(ENTRY_LEAD_IN, 4.25)).toEqual([
            `${frameOf(4)}:62:on:post-entry-pass`,
            `${frameOf(4.15)}:62:on:later-passes`,
            `${frameOf(4.5)}:62:off:post-entry-pass`,
            `${frameOf(4.65)}:62:off:later-passes`,
        ]);
    });

    it('drops a duplicate post-entry-pass note pair sharing an exact strike frame and key with later-passes', () => {
        midiStore.set({
            probabilitySeed: 3,
            notesByClipId: {
                'lead-clip': [
                    { id: 'n0', pitch: 62, startBeat: 3.9, duration: 0.5, velocity: 100, channel: 0 },
                    { id: 'n1', pitch: 62, startBeat: 7.9, duration: 0.5, velocity: 100, channel: 0 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });

        expect(placementsOf(ENTRY_LEAD_IN, 4.25)).toEqual([
            `${frameOf(4.15)}:62:on:later-passes`,
            `${frameOf(4.65)}:62:off:later-passes`,
        ]);
    });

    it('drops a post-entry-pass note pair whose strike lands inside an active same-key later-passes note, keeping touching edges and other channels', () => {
        const shortLoop = { startSeconds: 4, endSeconds: 6 };
        const shortEntry = { startSeconds: 3, endSeconds: 6 };
        function placementsInShortLoop(delay: number): string[] {
            mocks.delayByStripId.set('lead', delay);
            const programme = readLiveMidiProgramme({
                stripTracks: [strip('lead')],
                attachedInstanceIds: new Set(),
                carriedStripIds: new Set(['lead']),
                sampleRate: SAMPLE_RATE,
                span: shortEntry,
                loopRegion: shortLoop,
            });
            const target = programme.targets[0];
            if (!target) {
                return [];
            }
            return target.events.map((event, index) => `${identity(event)}:${target.passScopes[index] ?? 'unscoped'}`);
        }

        // Reverse-order overlap: later-passes 4.0..4.5 spans post-entry-pass strike at 4.15.
        midiStore.set({
            probabilitySeed: 3,
            notesByClipId: {
                'lead-clip': [
                    { id: 'n0', pitch: 62, startBeat: 3.9, duration: 0.5, velocity: 100, channel: 0 },
                    { id: 'n1', pitch: 62, startBeat: 5.75, duration: 0.5, velocity: 100, channel: 0 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(placementsInShortLoop(4.25)).toEqual([
            `${frameOf(4)}:62:on:later-passes`,
            `${frameOf(4.5)}:62:off:later-passes`,
        ]);

        // Touching boundary: later-passes releases on 4.15 right as post-entry-pass strikes on 4.15.
        midiStore.set({
            probabilitySeed: 3,
            notesByClipId: {
                'lead-clip': [
                    { id: 'n0', pitch: 62, startBeat: 3.9, duration: 0.5, velocity: 100, channel: 0 },
                    { id: 'n1', pitch: 62, startBeat: 5.75, duration: 0.15, velocity: 100, channel: 0 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(placementsInShortLoop(4.25)).toEqual([
            `${frameOf(4)}:62:on:later-passes`,
            `${frameOf(4.15)}:62:off:later-passes`,
            `${frameOf(4.15)}:62:on:post-entry-pass`,
            `${frameOf(4.65)}:62:off:post-entry-pass`,
        ]);

        // Different channel: same pitch 62 on ch 1 rings independently of ch 0.
        midiStore.set({
            probabilitySeed: 3,
            notesByClipId: {
                'lead-clip': [
                    { id: 'n0', pitch: 62, startBeat: 3.9, duration: 0.5, velocity: 100, channel: 1 },
                    { id: 'n1', pitch: 62, startBeat: 5.75, duration: 0.5, velocity: 100, channel: 0 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(placementsInShortLoop(4.25)).toEqual([
            `${frameOf(4)}:62:on:later-passes`,
            `${frameOf(4.15)}:62:on:post-entry-pass`,
            `${frameOf(4.5)}:62:off:later-passes`,
            `${frameOf(4.65)}:62:off:post-entry-pass`,
        ]);
    });

    it('prefetches an exact-loop-start post-entry-pass note during pass 1 before pass 2 starts', async () => {
        writeNotes('lead', [3.75]);
        const store = await startLoopAt(3, 4.25);

        await renderPassSegment(store, 3, 0);
        // Before pumping pass 2, the exact-4.0 note must already be resident in the engine store.
        expect(store.render(4.0, 4.125).filter((entry) => entry.endsWith(':on'))).toEqual([on(4.0, 60)]);
    });

    it('starts a fresh entry pass when only loop endSeconds changes while rolling', async () => {
        writeNotes('lead', [3.9, 5, 6.9]);
        const store = await startLoopAt(3, DELAY_SECONDS);

        await renderPassSegment(store, 3, 0);
        await pumpNativeLiveMidiWriter({
            positionSeconds: LOOP.startSeconds,
            loopWraps: 1,
            writerEpoch: nativeLiveMidiWriter.epoch,
        });
        await renderPassSegment(store, LOOP.startSeconds, 1);
        await pumpNativeLiveMidiWriter({
            positionSeconds: LOOP.startSeconds,
            loopWraps: 2,
            writerEpoch: nativeLiveMidiWriter.epoch,
        });

        const shortenedRegion = { startSeconds: 4, endSeconds: 7, enabled: true };
        nativeLiveGraphSession.loopRegion = shortenedRegion;
        await rearmNativeLiveMidiWriterInPlace({
            positionSeconds: 4.05,
            loopWraps: 2,
        });

        // Under loop 4..7, note 62 (6.9 + 0.25 = 7.15) wraps to 4.15:later-passes and must stay silent
        // on the shortened region's entry pass.
        expect(await renderPassSegment(store, 4.05, 2, shortenedRegion)).toEqual([on(5.25, 61)]);
    });
});

/**
 * The state in force where a pass enters and where a wrap lands (#7685): the
 * entry chase is asked of the read target by position (`chaseAt`), apart from
 * its events, the wrap chase is an ordinary stored message at the loop start
 * and so moves with the strip's compensation like every other one.
 */
type ControllerWrite = { channel: number; controller: number; value: number };

describe('readLiveMidiProgramme chasing a hosted instrument’s state', () => {
    const REGION = { ...LOOP, enabled: true };

    /** Sustain pressed on beat 2, ahead of the loop, and lifted on beat 6, inside it. */
    function writePedalAcrossTheLoopStart(): void {
        midiStore.set({
            probabilitySeed: 3,
            notesByClipId: {},
            ccByClipId: {
                'lead-clip': [
                    { id: 'down', controller: 64, value: 127, beat: 2, channel: 0 },
                    { id: 'up', controller: 64, value: 0, beat: 6, channel: 0 },
                ],
            },
            pitchBendByClipId: {},
        });
    }

    function read(input: {
        deviceType: string;
        span: { startSeconds: number; endSeconds: number };
        loopRegion?: typeof REGION;
    }) {
        mocks.delayByStripId.set('lead', DELAY_SECONDS);
        return readLiveMidiProgramme({
            stripTracks: [strip('lead', input.deviceType)],
            attachedInstanceIds: new Set([HOSTED_INSTANCE_ID]),
            carriedStripIds: new Set(['lead']),
            sampleRate: SAMPLE_RATE,
            span: input.span,
            loopRegion: input.loopRegion,
        });
    }

    const pedal = (time: number, value: number) => ({
        time,
        channel: 0,
        message: { kind: 'control-change', controller: 64, value },
    });

    /** The pass that renders after the edge: admitted from `seconds`, wrapping to `loopStartSeconds` or straight. */
    const entryAt = (seconds: number, loopStartSeconds: number | null = null) => ({
        admittedFromSeconds: seconds,
        loopStartSeconds,
    });

    it('adds the state at the loop start to the programme, every pass, where the compensation places the loop start', () => {
        writePedalAcrossTheLoopStart();

        const target = read({ deviceType: 'external-plugin', span: LOOP, loopRegion: REGION }).targets[0];

        expect(target?.events).toEqual([pedal(4 + DELAY_SECONDS, 127), pedal(6 + DELAY_SECONDS, 0)]);
        expect(target?.passScopes).toEqual(['every-pass', 'every-pass']);
    });

    it('answers the state at the strip’s own note time for an engine position, apart from the events', () => {
        writePedalAcrossTheLoopStart();

        const target = read({ deviceType: 'external-plugin', span: LOOP, loopRegion: REGION }).targets[0];

        expect(target?.chaseAt?.(4.5, entryAt(4.5, LOOP.startSeconds))).toEqual([pedal(4.5 - DELAY_SECONDS, 127)]);
        expect(target?.events.map((event) => event.time)).toEqual([4 + DELAY_SECONDS, 6 + DELAY_SECONDS]);
    });

    it('chases no pedal where the stream has already let it go', () => {
        writePedalAcrossTheLoopStart();

        const target = read({
            deviceType: 'external-plugin',
            span: { startSeconds: 6.5, endSeconds: LOOP.endSeconds },
            loopRegion: REGION,
        }).targets[0];

        expect(target?.chaseAt?.(6.5, entryAt(6.5, LOOP.startSeconds))).toEqual([]);
    });

    it('still emits a target with no events where the chase holds a pedal across a stretch with no clip', () => {
        midiStore.set({
            probabilitySeed: 3,
            notesByClipId: {},
            ccByClipId: { 'lead-clip': [{ id: 'down', controller: 64, value: 127, beat: 2, channel: 0 }] },
            pitchBendByClipId: {},
        });

        const programme = read({
            deviceType: 'external-plugin',
            span: { startSeconds: 20, endSeconds: Number.POSITIVE_INFINITY },
        });

        expect(programme.targets).toHaveLength(1);
        expect(programme.targets[0]?.events).toEqual([]);
        expect(programme.targets[0]?.chaseAt?.(20, entryAt(20))).toEqual([pedal(20 - DELAY_SECONDS, 127)]);
    });

    it('chases nothing to a built-in instrument', () => {
        writePedalAcrossTheLoopStart();
        writeNotes('lead', [5], [2, 6]);

        const programme = read({ deviceType: 'fermenter', span: LOOP, loopRegion: REGION });

        expect(programme.targets[0]?.chaseAt).toBeUndefined();
        expect(programme.targets[0]?.events.every(isMidiNoteEvent)).toBe(true);
    });

    /** RPN 0 selected on beat 1, then a Data Increment on beat 2: a step with no Data Entry before it. */
    function writeUnanchoredBendRangeStep(): void {
        midiStore.set({
            probabilitySeed: 3,
            notesByClipId: {},
            ccByClipId: {
                'lead-clip': [
                    { id: 'rpn-msb', controller: 101, value: 0, beat: 1, channel: 0 },
                    { id: 'rpn-lsb', controller: 100, value: 0, beat: 1.1, channel: 0 },
                    { id: 'step', controller: 96, value: 0, beat: 2, channel: 0 },
                ],
            },
            pitchBendByClipId: {},
        });
    }

    it('restores a registered parameter’s select and data in the chase through the injected projector', () => {
        midiStore.set({
            probabilitySeed: 3,
            notesByClipId: {},
            ccByClipId: {
                'lead-clip': [
                    { id: 'msb', controller: 101, value: 0, beat: 1, channel: 0 },
                    { id: 'lsb', controller: 100, value: 0, beat: 1, channel: 0 },
                    { id: 'data', controller: 6, value: 12, beat: 2, channel: 0 },
                ],
            },
            pitchBendByClipId: {},
        });

        const target = read({
            deviceType: 'external-plugin',
            span: { startSeconds: 3, endSeconds: LOOP.endSeconds },
        }).targets[0];

        expect(target?.chaseAt?.(3, entryAt(3)).map(({ message }) => message)).toEqual([
            { kind: 'control-change', controller: 101, value: 0 },
            { kind: 'control-change', controller: 100, value: 0 },
            { kind: 'control-change', controller: 6, value: 12 },
        ]);
    });

    it('keeps a target whose window starts after its last stored message, chasing from it', () => {
        writePedalAcrossTheLoopStart();

        const target = read({
            deviceType: 'external-plugin',
            span: { startSeconds: 6.5, endSeconds: LOOP.endSeconds },
        }).targets[0];

        expect(target?.events).toEqual([]);
        expect(target?.chaseAt?.(4.5 + DELAY_SECONDS, entryAt(4.5 + DELAY_SECONDS))).toEqual([pedal(4.5, 127)]);
        expect(target?.chaseAt?.(6.5 + DELAY_SECONDS, entryAt(6.5 + DELAY_SECONDS))).toEqual([]);
    });

    /**
     * A loop through two wraps, entered from before its start, with a Data
     * Increment no Data Entry ever set stored before the loop: every message a
     * pass delivers (the entry chase, the stored messages, the wrap's restore)
     * is fed to the registered-parameter decoder in time order, and the range
     * must be the same after the first pass and the second. A relative step
     * replayed by the wrap's chase would move the bend range once per pass.
     */
    it('leaves the bend range the same after each pass of a loop through two wraps', () => {
        writeUnanchoredBendRangeStep();
        const target = read({
            deviceType: 'external-plugin',
            span: { startSeconds: 0, endSeconds: LOOP.endSeconds },
            loopRegion: REGION,
        }).targets[0];
        const delivered = (scopes: readonly string[]) => {
            const messages: ControllerWrite[] = [];
            for (const [index, event] of (target?.events ?? []).entries()) {
                if (!scopes.includes(target?.passScopes[index] ?? 'unscoped') || isMidiNoteEvent(event)) {
                    continue;
                }
                if (event.message.kind === 'control-change') {
                    messages.push({
                        channel: event.channel,
                        controller: event.message.controller,
                        value: event.message.value,
                    });
                }
            }
            return messages;
        };
        const entry: ControllerWrite[] = [];
        for (const event of target?.chaseAt?.(0, entryAt(0, LOOP.startSeconds)) ?? []) {
            if (event.message.kind === 'control-change') {
                entry.push({
                    channel: event.channel,
                    controller: event.message.controller,
                    value: event.message.value,
                });
            }
        }
        const first = [...entry, ...delivered(['entry-pass', 'every-pass'])];
        const second = [...first, ...delivered(['every-pass', 'later-passes'])];
        const third = [...second, ...delivered(['every-pass', 'later-passes'])];

        const [afterFirst, afterSecond, afterThird] = [first, second, third].map(decodeRegisteredParameterState);
        expect(afterFirst?.bendRangeSemitones).toBe(3);
        expect(afterSecond).toEqual(afterFirst);
        expect(afterThird).toEqual(afterFirst);
    });
});

/**
 * The loop region as the transport hands it (#7685): the exact seconds a beat
 * integrates to at 140 BPM, which at 48 kHz fall between two frames, while every
 * stored message sits on the whole frame the projector rounds it to. A Data
 * Increment stored on the loop start's beat and the chase the loop start
 * restores share that frame, and the instrument must end every pass on the
 * bend range continuous play gives: select, Data Entry 2, then +1, once.
 */
describe('a loop start between two frames under a data increment stored on it', () => {
    const TEMPO_BPM = 140;
    const LOOP_BEATS = 4;
    const PLAYHEAD_STEP_SECONDS = 0.125;
    const APPLIED: AudioGraphApplyResult = {
        acceptance: 'accepted',
        application: 'applied',
        runtimeRevision: 1,
        reports: [],
    };

    type Control = Readonly<{ channel: number; controller: number; value: number }>;

    const secondsAtBeat = (beat: number): number => (beat * 60) / TEMPO_BPM;
    const frameOf = (seconds: number): number => Math.round(seconds * SAMPLE_RATE);

    function controlOf(event: AudioGraphScheduledMidiEvent): Control[] {
        if (isMidiNoteEvent(event) || event.message.kind !== 'control-change') {
            return [];
        }
        return [{ channel: event.channel, controller: event.message.controller, value: event.message.value }];
    }

    /**
     * A store with the engine's persistence: entries are addressed by frame, a
     * frame's entries reach the instrument in the order they were scheduled, and
     * a render delivers the entries its frames cover.
     */
    function engineStore(): { render: (from: number, to: number) => AudioGraphScheduledMidiEvent[] } {
        let stored: AudioGraphScheduledMidiEvent[] = [];
        nativeLiveGraphSession.backend = {
            backendId: 'loop-start-between-frames-spec',
            apply: (batch: AudioGraphCommandBatch) => {
                for (const command of batch.commands) {
                    if (command.kind === 'clear-midi') {
                        const to = command.toTime === null ? Infinity : frameOf(command.toTime);
                        stored = stored.filter(
                            (event) => frameOf(event.time) < frameOf(command.fromTime) || frameOf(event.time) >= to
                        );
                    }
                    if (command.kind === 'schedule-midi') {
                        stored = [...stored, ...command.notes].sort(
                            (left, right) => frameOf(left.time) - frameOf(right.time)
                        );
                    }
                }
                return Promise.resolve(APPLIED);
            },
            dispose: () => undefined,
        };
        return {
            render: (from, to) =>
                stored.filter((event) => frameOf(event.time) >= frameOf(from) && frameOf(event.time) < frameOf(to)),
        };
    }

    /** RPN 0 selected and its Data Entry ahead of the loop, and a Data Increment on the loop start's beat. */
    function writeBendRangeIncrementOn(loopStartBeat: number): void {
        midiStore.set({
            probabilitySeed: 3,
            notesByClipId: {},
            ccByClipId: {
                'lead-clip': [
                    { id: 'rpn-msb', controller: 101, value: 0, beat: loopStartBeat - 0.75, channel: 0 },
                    { id: 'rpn-lsb', controller: 100, value: 0, beat: loopStartBeat - 0.75, channel: 0 },
                    { id: 'data', controller: 6, value: 2, beat: loopStartBeat - 0.5, channel: 0 },
                    { id: 'step', controller: 96, value: 0, beat: loopStartBeat, channel: 0 },
                ],
            },
            pitchBendByClipId: {},
        });
    }

    type Heard = Readonly<{ entry: readonly AudioGraphScheduledMidiEvent[]; passes: AudioGraphScheduledMidiEvent[][] }>;

    /** What the instrument is handed: the entry chase, then each pass, entering at `entryBeat`. */
    async function heardByPass(loopStartBeat: number, entryBeat: number, passes: number): Promise<Heard> {
        const loopStartSeconds = secondsAtBeat(loopStartBeat);
        const loopEndSeconds = secondsAtBeat(loopStartBeat + LOOP_BEATS);
        const entrySeconds = secondsAtBeat(entryBeat);
        nativeLiveGraphSession.loopRegion = {
            enabled: true,
            startSeconds: loopStartSeconds,
            endSeconds: loopEndSeconds,
        };
        nativeLiveGraphSession.loopEnabled = true;
        const store = engineStore();
        await armNativeLiveMidiWriter({
            stripTracks: [strip('lead', 'external-plugin')],
            attachedInstanceIds: new Set([HOSTED_INSTANCE_ID]),
            carriedStripIds: new Set(['lead']),
            sampleRate: SAMPLE_RATE,
            positionSeconds: entrySeconds,
        });
        const entry =
            nativeLiveMidiWriter.pass?.targets[0]?.chaseAt?.(entrySeconds, {
                admittedFromSeconds: entrySeconds,
                loopStartSeconds,
            }) ?? [];
        const heard: AudioGraphScheduledMidiEvent[][] = [[]];
        let position = entrySeconds;
        while (heard.length <= passes) {
            const next = Math.min(position + PLAYHEAD_STEP_SECONDS, loopEndSeconds);
            heard.at(-1)?.push(...store.render(position, next));
            position = next >= loopEndSeconds ? loopStartSeconds : next;
            if (next >= loopEndSeconds) {
                heard.push([]);
            }
            await pumpNativeLiveMidiWriter({
                positionSeconds: position,
                loopWraps: heard.length - 1,
                writerEpoch: nativeLiveMidiWriter.epoch,
            });
        }
        return { entry, passes: heard.slice(0, passes) };
    }

    beforeEach(() => {
        disarmNativeLiveMidiWriter();
        offlinePpqEndpointProjectorState.project = ({ startPpq, endPpq, sampleRate }) => {
            const startSamples = Math.round(secondsAtBeat(startPpq) * sampleRate);
            const endSamples = Math.round(secondsAtBeat(endPpq) * sampleRate);
            return {
                startSamples,
                endSamples,
                durationSamples: endSamples - startSamples,
                startSeconds: startSamples / sampleRate,
                endSeconds: endSamples / sampleRate,
                durationSeconds: (endSamples - startSamples) / sampleRate,
            };
        };
        nativeLiveGraphSession.rolling = true;
        nativeLiveGraphSession.pending = Promise.resolve();
        nativeLiveGraphSession.nativeChainByStripId = new Map();
        nativeLiveGraphSession.compensationDelaysByStripId = new Map();
    });

    afterEach(() => {
        disarmNativeLiveMidiWriter();
        nativeLiveGraphSession.backend = null;
        nativeLiveGraphSession.loopRegion = null;
        nativeLiveGraphSession.loopEnabled = false;
    });

    it.each([
        ['upper', 2, 0.857],
        ['lower', 1, 0.429],
    ])(
        'applies the increment once per pass across two wraps, a loop start in the %s half of its frame',
        async (_half, loopStartBeat, frameFraction) => {
            const exactFrame = secondsAtBeat(loopStartBeat) * SAMPLE_RATE;
            expect(exactFrame - Math.floor(exactFrame)).toBeCloseTo(frameFraction, 3);
            writeBendRangeIncrementOn(loopStartBeat);

            const heard = await heardByPass(loopStartBeat, 0, 3);
            const entry = heard.entry.flatMap(controlOf);
            const passes = heard.passes.map((pass) => pass.flatMap(controlOf));
            const continuousPlay = [
                { channel: 0, controller: 101, value: 0 },
                { channel: 0, controller: 100, value: 0 },
                { channel: 0, controller: 6, value: 2 },
                { channel: 0, controller: 96, value: 0 },
            ];
            const stateAfterEachPass = passes.map((_pass, index) =>
                decodeRegisteredParameterState([entry, ...passes.slice(0, index + 1)].flat())
            );

            expect(decodeRegisteredParameterState(continuousPlay)).toMatchObject({ bendRangeSemitones: 3 });
            expect(stateAfterEachPass).toEqual(passes.map(() => decodeRegisteredParameterState(continuousPlay)));
        }
    );

    /**
     * The engine wraps to the loop start's whole frame, and a note on that beat
     * sits on that frame: the pass admits it, though the exact seconds of a loop
     * start in the lower half of its frame are a hair later than the note's.
     */
    it('sounds a note on the loop start’s beat on every pass, a loop start in the lower half of its frame', async () => {
        const loopStartBeat = 1;
        midiStore.set({
            probabilitySeed: 3,
            notesByClipId: {
                'lead-clip': [{ id: 'n0', pitch: 60, startBeat: loopStartBeat, duration: 0.5, velocity: 100 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });

        const heard = await heardByPass(loopStartBeat, loopStartBeat + 1, 3);
        const strikes = heard.passes.map((pass) =>
            pass.flatMap((event) => (isMidiNoteEvent(event) && event.isNoteOn ? [frameOf(event.time)] : []))
        );

        const loopStartFrame = frameOf(secondsAtBeat(loopStartBeat));
        expect(strikes).toEqual([[], [loopStartFrame], [loopStartFrame]]);
    });
});
