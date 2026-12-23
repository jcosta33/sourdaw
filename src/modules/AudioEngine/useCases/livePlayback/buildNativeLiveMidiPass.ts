import { logger } from '#/infra/logger/appLogger';
import { type Track } from '#/modules/Arrangement/stores';

import { type AudioGraphScheduledMidiEvent } from '../../models/AudioGraphBackend';
import { type EngineLoopRegion } from '../../models/EngineTransportPosition';

import { type LoopPassScope } from './delayedLoopPassPlacement';
import { isMidiNoteEvent } from './isMidiNoteEvent';
import { loopMidiWindowBatch } from './loopMidiWindowBatch';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';
import {
    nativeLiveMidiWriter,
    type LiveMidiFrameGroup,
    type LiveMidiWriterPass,
    type LiveMidiWriterTarget,
    type MidiWriterBatch,
} from './nativeLiveMidiWriterState';
import { type LiveMidiProgrammeExclusion, type LiveMidiSpan } from './projectLiveMidiProgramme';
import { readLiveMidiProgramme } from './readLiveMidiProgramme';
import { secondsToFrames } from './secondsToFrames';

export type BuildNativeLiveMidiPassInput = Readonly<{
    stripTracks: readonly Track[];
    attachedInstanceIds: ReadonlySet<string>;
    carriedStripIds: ReadonlySet<string>;
    sampleRate: number;
    positionSeconds: number;
    loopRegion: EngineLoopRegion | null;
    entryLoopWraps?: number | null;
    loopWraps?: number | null;
}>;

export type BuiltNativeLiveMidiPass = Readonly<{
    pass: LiveMidiWriterPass;
    openingBatch: MidiWriterBatch;
    exclusions: readonly LiveMidiProgrammeExclusion[];
}>;

type PassSpan = LiveMidiSpan & Readonly<{ looping: boolean }>;

function indexLoopMidiFrames(
    events: readonly AudioGraphScheduledMidiEvent[],
    sampleRate: number
): readonly LiveMidiFrameGroup[] {
    const groups: { frame: number; firstEventIndex: number; endEventIndex: number }[] = [];
    for (const [index, event] of events.entries()) {
        const frame = secondsToFrames(event.time, sampleRate);
        const previous = groups.at(-1);
        if (previous?.frame === frame) {
            previous.endEventIndex = index + 1;
        } else {
            groups.push({ frame, firstEventIndex: index, endEventIndex: index + 1 });
        }
    }
    return groups;
}

function indexLoopMidiNotePartners(
    events: readonly AudioGraphScheduledMidiEvent[],
    passScopes: readonly LoopPassScope[] | undefined
): readonly (number | undefined)[] {
    const partners: (number | undefined)[] = Array.from({ length: events.length }, () => undefined);
    const open = new Map<string, number>();
    for (const [index, event] of events.entries()) {
        if (!isMidiNoteEvent(event)) {
            continue;
        }
        const key = `${passScopes?.[index] ?? 'every-pass'}:${event.channel * 128 + event.note}`;
        if (event.isNoteOn) {
            open.set(key, index);
            continue;
        }
        const onset = open.get(key);
        if (onset !== undefined) {
            partners[onset] = index;
            partners[index] = onset;
            open.delete(key);
        }
    }
    return partners;
}

function passSpan(positionSeconds: number, sampleRate: number, loopRegion: EngineLoopRegion | null): PassSpan {
    const positionFrame = secondsToFrames(positionSeconds, sampleRate);
    if (!loopRegion) {
        return { startSeconds: 0, endSeconds: Number.POSITIVE_INFINITY, looping: false };
    }
    const entersFromBefore = positionFrame < secondsToFrames(loopRegion.startSeconds, sampleRate);
    return {
        startSeconds: entersFromBefore ? positionFrame / sampleRate : loopRegion.startSeconds,
        endSeconds: loopRegion.endSeconds,
        looping: true,
    };
}

function prepareLoopMidi(
    events: readonly AudioGraphScheduledMidiEvent[],
    passScopes: readonly LoopPassScope[] | undefined,
    positionSeconds: number,
    sampleRate: number
): Pick<LiveMidiWriterTarget, 'loopFrameGroups' | 'loopNotePartners' | 'loopOpeningNoteOffIndices' | 'loopPassScopes'> {
    const partners = indexLoopMidiNotePartners(events, passScopes);
    const position = secondsToFrames(positionSeconds, sampleRate);
    const spanningOffs: number[] = [];
    for (const [index, event] of events.entries()) {
        const partner = partners[index];
        const onset = partner === undefined ? undefined : events[partner];
        if (
            isMidiNoteEvent(event) &&
            !event.isNoteOn &&
            onset &&
            secondsToFrames(event.time, sampleRate) >= position &&
            secondsToFrames(onset.time, sampleRate) < position
        ) {
            spanningOffs.push(index);
        }
    }
    return {
        loopFrameGroups: indexLoopMidiFrames(events, sampleRate),
        loopNotePartners: partners,
        loopOpeningNoteOffIndices: spanningOffs,
        loopPassScopes: passScopes,
    };
}

/** Log MIDI exclusions once per distinct signature across arms. */
export function reportNativeLiveMidiExclusions(exclusions: readonly LiveMidiProgrammeExclusion[]): void {
    const lines = exclusions.map(
        (exclusion) => `[AudioEngine] live MIDI excluded strip ${exclusion.stripId}: ${exclusion.reason}`
    );
    const signature = lines.join('\n');
    if (signature === nativeLiveMidiWriter.reportedExclusions) {
        return;
    }
    nativeLiveMidiWriter.reportedExclusions = signature;
    for (const line of lines) {
        logger.warn(line);
    }
}

export function buildNativeLiveMidiPass(input: BuildNativeLiveMidiPassInput): BuiltNativeLiveMidiPass {
    const span = passSpan(input.positionSeconds, input.sampleRate, input.loopRegion);
    const programme = readLiveMidiProgramme({
        stripTracks: input.stripTracks,
        attachedInstanceIds: input.attachedInstanceIds,
        carriedStripIds: input.carriedStripIds,
        sampleRate: input.sampleRate,
        span,
        loopRegion: input.loopRegion,
        compensationDelaysByStripId: nativeLiveGraphSession.compensationDelaysByStripId,
    });
    const trackNameById = new Map(input.stripTracks.map((track): [string, string] => [track.id, track.name]));
    const pass: LiveMidiWriterPass = {
        stripTracks: input.stripTracks,
        carriedStripIds: input.carriedStripIds,
        sampleRate: input.sampleRate,
        probabilitySeed: programme.probabilitySeed,
        entrySeconds: input.positionSeconds,
        looping: span.looping,
        loopRegion: input.loopRegion,
        lastLoopWraps: null,
        entryLoopWraps: span.looping ? (input.entryLoopWraps ?? null) : null,
        observedLoopWraps: span.looping ? (input.loopWraps ?? null) : null,
        lastClearedBeforeSeconds: 0,
        openingPending: true,
        refusalReported: false,
        targets: programme.targets.map((entry): LiveMidiWriterTarget => {
            const device = input.stripTracks
                .find((track) => track.id === entry.target.trackId)
                ?.devices.find((candidate) => candidate.id === entry.target.deviceId);
            return {
                target: entry.target,
                deviceName: device?.name ?? entry.target.deviceId,
                trackName: trackNameById.get(entry.target.trackId) ?? entry.target.trackId,
                events: entry.events,
                chaseAt: entry.chaseAt,
                ...prepareLoopMidi(entry.events, entry.passScopes, input.positionSeconds, input.sampleRate),
                cursor: 0,
                held: 0,
                heldEventIndices: [],
                saturationReported: false,
            };
        }),
    };
    const openingLoopWraps = pass.looping ? (input.loopWraps ?? null) : null;
    const openingBatch = loopMidiWindowBatch(pass, input.positionSeconds, openingLoopWraps, true);
    return { pass, openingBatch, exclusions: programme.exclusions };
}
