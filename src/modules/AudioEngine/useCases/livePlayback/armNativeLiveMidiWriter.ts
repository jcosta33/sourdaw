/**
 * Open a pass of live MIDI over the span the session is playing (#3892).
 *
 * A looping pass projects the whole region but only admits a capacity-bounded
 * window ahead of the entry position, including the region head when that
 * window crosses the seam. The native store replays retained entries, while
 * the pump clears spent trail and replenishes missing upcoming entries.
 * Each admitted on reserves its real off even beyond that horizon: a later
 * rewrite must remove an off for the native engine to record release debt.
 *
 * ── Where a non-looping pass ends, and why nowhere ────────────────────────
 *
 * It does not end. The audio programme's last playback is not this span's
 * bound: a project whose only material is MIDI schedules no playback at all,
 * and a span closed at that end would carry no note whatsoever. Every note past
 * the playhead is projected instead, and what leaves on each tick is bounded by
 * the writer's own lookahead and trail ({@link pumpNativeLiveMidiWriter}) —
 * which is the only bound that has ever decided what the store holds.
 *
 * ── Clear all, then schedule, in one batch ────────────────────────────────
 *
 * `clear-midi 0..null` wipes every store this pass names, and this pass is
 * refilled to the horizon in the same batch: a batch is one visibility, so a
 * clear split from the notes that replace it would land first and release a
 * note the rewrite only meant to move ({@link AudioGraphScheduleMidiCommand}).
 *
 * A store the outgoing pass named that this one drops is a different matter.
 * A chain edit can move a strip's sink between one arm and the next — an
 * instrument inserted ahead of another takes over as the note carrier, and the
 * device it displaced keeps whatever the outgoing pass left in its store
 * unless something clears it, so the part would otherwise sound on both — but
 * the pass that named that target is about to be overwritten, and a batch can
 * be refused or thrown with no later chance to retry from the pass itself.
 * That clear is therefore owed rather than sent here: recorded in the writer
 * state ({@link nativeLiveMidiWriter.owedClears}), sent in its own batch ahead
 * of this one ({@link settleOwedMidiClears}), retried by every later arm until
 * the engine takes it, and forgotten once the chain record no longer lists the
 * device — naming one it has already released refuses a batch whole
 * (`graph.rs`'s `midi_device_plugin_id`). The settle spans an await a newer
 * arm or a disarm can run behind, so this arm pins the epoch it bumped before
 * that await and checks it again after: a superseded arm discharges nothing
 * and sends no opening batch, leaving both to whichever arm now owns the
 * writer.
 *
 * ── Before the roll, never after it ───────────────────────────────────────
 *
 * `apply_due_midi_notes` delivers nothing while the transport is stopped, and
 * an entry the playhead has already passed is dropped rather than delivered
 * late. So the batch has to be in the store before the engine starts advancing
 * — which is why this is awaited ahead of the roll rather than fired behind it,
 * and why it applies through the backend directly rather than queueing behind
 * work the caller is itself in the middle of.
 */

import { logger } from '#/infra/logger/appLogger';
import { type Track } from '#/modules/Arrangement/stores';

import { type AudioGraphDeviceTarget, type AudioGraphScheduledMidiEvent } from '../../models/AudioGraphBackend';
import { type EngineLoopRegion } from '../../models/EngineTransportPosition';

import { applyMidiBatch } from './applyMidiBatch';
import { type LoopPassScope } from './delayedLoopPassPlacement';
import { isMidiNoteEvent } from './isMidiNoteEvent';
import { loopFrameSeconds } from './loopFrameSeconds';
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
import { settleOwedMidiClears } from './settleOwedMidiClears';
import { watchNativeLiveMidiEdits } from './watchNativeLiveMidiEdits';

export type ArmNativeLiveMidiWriterInput = Readonly<{
    /** The strips the session's topology built — the only ones a note may address. */
    stripTracks: readonly Track[];
    /**
     * The instances the native engine currently owns, from {@link readAttachedEngineInstanceIds}.
     *
     * The caller's, never read here, and that is the whole point: the caller
     * projected its topology against one attach state, and an instrument the
     * writer read from a *fresher* one would be voiced by neither carrier —
     * gated out of Web Audio by no batch, and sent notes by an engine whose
     * graph has no body for it.
     */
    attachedInstanceIds: ReadonlySet<string>;
    /**
     * The strips the topology batch built with `contributesAudio: true`.
     *
     * From the batch the standing topology installed, never the session's
     * claimed set: a shadowed monitor or a roll that never took claims
     * nothing, while the engine still builds every contributing strip.
     */
    carriedStripIds: ReadonlySet<string>;
    /** The frame grid this session's notes are placed on. */
    sampleRate: number;
    /** Where this pass begins, on the engine clock. */
    positionSeconds: number;
}>;

type PassSpan = LiveMidiSpan & Readonly<{ looping: boolean }>;

/** Prepare once per arm; every later tick visits only indexed windows and residents. */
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

/**
 * Projection resolves same-key overlaps before emitting this ordered programme.
 * Notes of different passes never sound together, so each pass scope pairs its
 * own: a wrapped note and an entry note can hold one key over the same frames.
 * A channel message holds no key, so it has no partner.
 */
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

/**
 * The region the engine wraps, on its own whole frames (`loopFrameSeconds`).
 *
 * The session holds the region as the transport handed it, in exact seconds a
 * loop beat integrates to, while every stored message and the engine itself sit
 * on whole frames. Converted here, once, so every comparison downstream (the
 * pass span, the admission span, the loop-start chase and its place among that
 * frame's stored messages) is a frame comparison.
 */
function engineLoopRegion(sampleRate: number): EngineLoopRegion | null {
    const { loopRegion, loopEnabled } = nativeLiveGraphSession;
    if (!loopEnabled || !loopRegion) {
        return null;
    }
    return { ...loopRegion, ...loopFrameSeconds(loopRegion, sampleRate) };
}

/**
 * The region a pass entered at `positionSeconds` wraps over, or `null` when it
 * plays straight through: the session's loop is enabled, holds a region, and the
 * entry frame lies before the region's end frame. The one rule both the pass
 * span and the entry chase of the edge that arms it decide by.
 */
export function loopRegionOfPassEnteredAt(positionSeconds: number, sampleRate: number): EngineLoopRegion | null {
    const region = engineLoopRegion(sampleRate);
    if (!region || secondsToFrames(positionSeconds, sampleRate) >= secondsToFrames(region.endSeconds, sampleRate)) {
        return null;
    }
    return region;
}

function passSpan(input: ArmNativeLiveMidiWriterInput, loopRegion: EngineLoopRegion | null): PassSpan {
    const positionFrame = secondsToFrames(input.positionSeconds, input.sampleRate);
    if (!loopRegion) {
        // Keep the source identity of already-sounding notes so a rewrite can
        // reserve their real releases. The window admits no past note-ons.
        return { startSeconds: 0, endSeconds: Number.POSITIVE_INFINITY, looping: false };
    }
    const entersFromBefore = positionFrame < secondsToFrames(loopRegion.startSeconds, input.sampleRate);
    return {
        startSeconds: entersFromBefore ? positionFrame / input.sampleRate : loopRegion.startSeconds,
        endSeconds: loopRegion.endSeconds,
        looping: true,
    };
}

/**
 * The producer drops what it cannot carry so one strip cannot refuse the whole
 * batch, but a drop nobody says out loud is an instrument that stays silent
 * with no account of why. Said once per set rather than once per arm: a note
 * edit re-arms, and repeating an unchanged list buries the change when the set
 * does move.
 */
function reportExclusions(exclusions: readonly LiveMidiProgrammeExclusion[]): void {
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

function targetKey(target: AudioGraphDeviceTarget): string {
    return `${target.trackId}::${target.deviceId}`;
}

/**
 * Mark every outgoing target this arm does not renew as owed a clear, and
 * clear the mark from every target it does.
 *
 * A target the incoming pass also names needs no owed entry: its own slot in
 * {@link openingBatch} wipes and refills it in this very arm's batch. A
 * target neither pass names is the one left holding the previous pass's
 * notes — an instrument the chain edit demoted, its sink taken over by the
 * device inserted ahead of it — and {@link settleOwedMidiClears} is the only
 * thing that ever addresses it again.
 */
function recordAbandonedTargets(
    outgoing: readonly LiveMidiWriterTarget[],
    incoming: readonly LiveMidiWriterTarget[]
): void {
    const incomingKeys = new Set(incoming.map((slot) => targetKey(slot.target)));
    for (const slot of outgoing) {
        const key = targetKey(slot.target);
        if (incomingKeys.has(key)) {
            continue;
        }
        nativeLiveMidiWriter.owedClears.set(key, slot.target);
    }
    for (const slot of incoming) {
        nativeLiveMidiWriter.owedClears.delete(targetKey(slot.target));
    }
}

/** The opening batch: every target's store wiped, then filled to the horizon. */
function openingBatch(pass: LiveMidiWriterPass, positionSeconds: number): MidiWriterBatch {
    return loopMidiWindowBatch(pass, positionSeconds, null, true);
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

export async function armNativeLiveMidiWriter(input: ArmNativeLiveMidiWriterInput): Promise<void> {
    const loopRegion = loopRegionOfPassEnteredAt(input.positionSeconds, input.sampleRate);
    const span = passSpan(input, loopRegion);
    const programme = readLiveMidiProgramme({
        stripTracks: input.stripTracks,
        attachedInstanceIds: input.attachedInstanceIds,
        carriedStripIds: input.carriedStripIds,
        sampleRate: input.sampleRate,
        span,
        loopRegion,
        compensationDelaysByStripId: nativeLiveGraphSession.compensationDelaysByStripId,
    });
    reportExclusions(programme.exclusions);

    const trackNameById = new Map(input.stripTracks.map((track): [string, string] => [track.id, track.name]));
    nativeLiveMidiWriter.epoch += 1;
    // Captured right after the bump, before any await, and used for everything
    // this arm does from here on: a re-read after the settle await below
    // would answer with a newer arm's epoch instead of this one's.
    const epoch = nativeLiveMidiWriter.epoch;
    // Any arm answers a re-read the outgoing pass owed: this one re-projects
    // every strip's notes, so a request still standing would re-arm again for
    // an edit this pass already carries.
    nativeLiveMidiWriter.pendingRearm = false;
    const pass: LiveMidiWriterPass = {
        stripTracks: input.stripTracks,
        carriedStripIds: input.carriedStripIds,
        sampleRate: input.sampleRate,
        probabilitySeed: programme.probabilitySeed,
        entrySeconds: input.positionSeconds,
        looping: span.looping,
        loopRegion,
        lastLoopWraps: null,
        entryLoopWraps: null,
        // The opening batch wipes each store whole, so the trail starts at the
        // head of the timeline and walks forward from there.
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
    // Read ahead of the assignment below: once the outgoing pass is
    // overwritten there is no other way back to what it was carrying.
    recordAbandonedTargets(nativeLiveMidiWriter.pass?.targets ?? [], pass.targets);
    nativeLiveMidiWriter.pass = pass;
    // For the life of the pass: a note edited under a rolling playhead has to
    // reach the store the engine is reading from.
    watchNativeLiveMidiEdits();
    // Claimed synchronously, before the first await below: the playhead feed
    // fires the pump right behind this call without waiting for it, and a
    // pump that read this pass between here and its own opening batch would
    // extend an uncleared store — the exact race the opening batch's own
    // clear exists to close. `applyMidiBatch` restates the same claim when it
    // sends and releases it in its `finally`, so the pass stays claimed for
    // this whole sequence; a pass with nothing to send leaves the claim standing
    // until the next arm's own, which costs nothing because the pump has nothing
    // to send for it either.
    nativeLiveMidiWriter.inFlightEpoch = epoch;

    // Ahead of this pass's own batch: a target the outgoing pass abandoned is
    // owed a clear this pass's own targets say nothing about, and it gets its
    // own visibility rather than riding in on this pass's.
    await settleOwedMidiClears(epoch);

    // A newer arm or a disarm owns the writer now: this pass's opening batch
    // belongs to a world that no longer exists, and `applyMidiBatch` sends
    // before it checks. Nothing to release either: the epoch only ever
    // increases, so a claim of this one can never equal a live epoch again, and
    // after a disarm the pump bails on the missing pass before it reads the
    // claim.
    if (nativeLiveMidiWriter.epoch !== epoch) {
        return;
    }

    await applyMidiBatch({
        pass,
        batch: openingBatch(pass, input.positionSeconds),
        epoch,
    });
}
