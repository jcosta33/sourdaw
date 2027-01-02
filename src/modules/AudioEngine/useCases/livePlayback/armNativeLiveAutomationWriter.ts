/**
 * Open a pass of live automation over the span the session is playing
 * (#3068, D3.c.4b).
 *
 * ── Where a pass begins, and why a loop is two spans ──────────────────────
 *
 * A pass always begins at the playhead. The engine's queue is a window the
 * audio thread walks forward through, and `RampedParam` resolves every stamp
 * the walk has already passed in the block it first sees them — so a span that
 * began behind the playhead would not replay the past, it would collapse it
 * into one block and sweep the fader through the whole of it at once.
 *
 * A loop region is therefore not by itself the span. `Scheduler::frames_until_loop_end`
 * wraps only a playhead already below the region's end, so playing from inside
 * a loop runs entry-to-end once and the region entire from then on, and playing
 * from at or past the end never wraps at all and is an ordinary pass to the end
 * of the programme. Both spans are read here, at arm: the seam arrives on an
 * animation frame, and a tick that has writes to send is no place to run a
 * projection over the stores.
 *
 * ── Clipping the seam, once ───────────────────────────────────────────────
 *
 * A ramp is never split, so a looped span drops a write still gliding at the
 * loop end rather than sending a trajectory the wrap will cancel mid-flight.
 * A write *stamped* at the end is dropped with it: the engine renders frames
 * strictly below a wrapping span's end and the wrap is not a locate, so the
 * playhead never walks past such a stamp and its queue slot is never released
 * — resent once per pass, it fills the lane's queue with dead copies of
 * itself. That is a property of the span, not of a moment in it, so it is
 * applied here — where the span is fixed for the life of the pass — instead
 * of being re-decided on every pump against numbers that cannot have changed.
 *
 * A compensated strip is the exception to "dropped" (#7610, #7689): its writes
 * sound a delay late, so the stretch the delay pushes past the loop end is
 * material from inside the region, and every pass after a wrap hears it that
 * far past the loop start ({@link wrapDelayedAutomationWrites}). A ramp
 * crossing the loop end whose landing falls strictly before the delayed loop
 * end is split at the loop end with its interpolated value: the entry span
 * carries the pre-seam half only, and the loop span folds the overhang to the
 * loop start behind an opening `step` at that cut value (with the post-seam
 * ramp starting one frame later so `RampedParam::cancel_stale` does not cancel
 * the step). The entry span still carries what the delay moved in from before
 * the loop start, which the loop span never reads. The end stamp stays dropped
 * either way, as do uncompensated ramps and compensated ramps landing at or
 * past the delayed loop end.
 *
 * ── Why it does not await its own first pump ──────────────────────────────
 *
 * Every caller runs inside the session's serialised command chain, and the
 * pump queues on that same chain. Awaiting it here would wait for the work
 * that is currently running to finish, which is this work.
 */

import { logger } from '#/infra/logger/appLogger';
import { findActiveVcaTrack, soloModeStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import { automationStore, modulationStore } from '#/modules/Automation/stores';
import { sidechainStore } from '#/modules/Routing/stores';

import {
    type AudioGraphAddSendCommand,
    type AudioGraphParameterTarget,
    type AudioGraphParameterWrite,
} from '../../models/AudioGraphBackend';

import { carryQueuedStamps } from './carryQueuedStamps';
import { currentStripTracks } from './currentStripTracks';
import { liveAutomationCompensationDelay } from './liveAutomationCompensationDelay';
import { liveAutomationTargetKey } from './liveAutomationTargetKey';
import { loopFrameSeconds } from './loopFrameSeconds';
import {
    nativeLiveAutomationWriter,
    writeStartSeconds,
    type LiveAutomationWriterTarget,
    type LiveAutomationWriterPass,
    type LiveVcaValues,
} from './nativeLiveAutomationWriterState';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { pumpNativeLiveAutomationWriter } from './pumpNativeLiveAutomationWriter';
import { readLiveAutomationWrites } from './readLiveAutomationWrites';
import { resolveNativeLiveSoloState } from './resolveNativeLiveSoloState';
import { secondsToFrames } from './secondsToFrames';
import { wrapDelayedAutomationWrites } from './wrapDelayedAutomationWrites';

export type ArmNativeLiveAutomationWriterInput = Readonly<{
    /** The strips the session's topology built — the only ones a write may address. */
    stripTracks: readonly Track[];
    /** The startup batch's sends, supplied only when first arming that topology. */
    installedSends?: readonly AudioGraphAddSendCommand[];
    /** The frame grid this session's programme is placed on. */
    sampleRate: number;
    /** Where the session's programme ends, on the engine clock. */
    programmeEndSeconds: number;
    /** Where this pass begins, on the engine clock. */
    positionSeconds: number;
    /**
     * The engine fence number reported by the command that put the transport
     * here — the locate, the roll, or the maps install this arm follows — or
     * `null` when that command reported none. See
     * {@link LiveAutomationWriterPass.provenAfterBatch}.
     */
    provenAfterBatch: number | null;
    /**
     * Whether this arm was preceded by a locate command that pruned stamps at or past
     * this position in the engine ledger (`QueueBudgets::apply_seek`).
     */
    seek?: boolean;
}>;

/** One stretch of the engine clock a pass sends writes for. */
type PassSpan = Readonly<{ startSeconds: number; endSeconds: number; clipsAtEnd: boolean; wrapsOverhang: boolean }>;

type PassSpans = Readonly<{ entry: PassSpan; loop: PassSpan | null }>;

function passSpans(input: ArmNativeLiveAutomationWriterInput): PassSpans {
    const { loopRegion, loopEnabled } = nativeLiveGraphSession;
    const wraps = loopEnabled && loopRegion !== null && input.positionSeconds < loopRegion.endSeconds;
    if (!wraps || !loopRegion) {
        return {
            entry: {
                startSeconds: input.positionSeconds,
                endSeconds: input.programmeEndSeconds,
                clipsAtEnd: false,
                wrapsOverhang: false,
            },
            loop: null,
        };
    }
    // The engine loops on the region's whole frames, so the spans are read on
    // them too: the producer then stamps the loop's own edges, delayed, on
    // the frames the seam geometry names (`loopSeamFrames`).
    const { startSeconds, endSeconds } = loopFrameSeconds(loopRegion, input.sampleRate);
    return {
        entry: { startSeconds: input.positionSeconds, endSeconds, clipsAtEnd: true, wrapsOverhang: false },
        loop: { startSeconds, endSeconds, clipsAtEnd: true, wrapsOverhang: true },
    };
}

/** Where a write's value arrives: a ramp's landing, any other shape's own stamp. */
function writeLandSeconds(write: AudioGraphParameterWrite): number {
    if (write.shape === 'ramp-to') {
        return write.landTime;
    }
    return write.time;
}

function orderedWrites(
    writes: readonly AudioGraphParameterWrite[],
    span: PassSpan,
    sampleRate: number,
    delaySeconds: number
): readonly AudioGraphParameterWrite[] {
    let placed = writes;
    if (span.clipsAtEnd && delaySeconds > 0) {
        placed = wrapDelayedAutomationWrites({ writes, span, delaySeconds, sampleRate });
    }
    const ordered = [...placed].sort((left, right) => writeStartSeconds(left) - writeStartSeconds(right));
    if (!span.clipsAtEnd) {
        return ordered;
    }
    // The release proof walks frames (`proven_popped`), so the start clip is
    // taken on the frame the stamp rounds onto: a write starting at or past
    // the end frame is one the engine can never walk past while it wraps.
    const endFrame = secondsToFrames(span.endSeconds, sampleRate);
    return ordered.filter(
        (write) =>
            secondsToFrames(writeStartSeconds(write), sampleRate) < endFrame &&
            secondsToFrames(writeLandSeconds(write), sampleRate) <= endFrame
    );
}

type SpanTargets = Readonly<{ targets: LiveAutomationWriterTarget[]; exclusions: readonly string[] }>;

function readSpan(input: ArmNativeLiveAutomationWriterInput, span: PassSpan): SpanTargets {
    const { entries, exclusions } = readLiveAutomationWrites({
        stripTracks: input.stripTracks,
        sampleRate: input.sampleRate,
        regionStartSeconds: span.startSeconds,
        regionEndSeconds: span.endSeconds,
    });
    const delayOf = span.clipsAtEnd ? liveAutomationCompensationDelay(input.stripTracks) : () => 0;
    const admitted = entries.filter(({ target }) => {
        if (target.kind !== 'track-send-level' || input.installedSends === undefined) {
            return true;
        }
        return input.installedSends.some((send) => send.trackId === target.trackId && send.busId === target.busId);
    });
    const targets = admitted
        .map((entry): LiveAutomationWriterTarget => {
            const delaySeconds = entry.target.kind === 'vca-fader' ? 0 : delayOf(entry.target.trackId);
            return {
                target: entry.target,
                writes: orderedWrites(entry.writes, span, input.sampleRate, delaySeconds),
                cursor: 0,
                queued: [],
            };
        })
        .filter((slot) => slot.writes.length > 0);
    const reported = exclusions.map(
        (exclusion) =>
            `[AudioEngine] live automation excluded ${exclusion.subjectId} on strip ` +
            `${exclusion.stripId}: ${exclusion.reason}`
    );
    return { targets, exclusions: reported };
}

/**
 * The producer drops what it cannot carry so one lane cannot silence a strip,
 * but a drop nobody says out loud is a fader that stops moving with no account
 * of why. Said once per set rather than once per arm: every locate and every
 * loop edit re-arms, and repeating an unchanged list is noise that buries the
 * change when the set does move.
 */
function reportExclusions(exclusions: readonly string[]): void {
    const signature = exclusions.join('\n');
    if (signature === nativeLiveAutomationWriter.reportedExclusions) {
        return;
    }
    nativeLiveAutomationWriter.reportedExclusions = signature;
    for (const exclusion of exclusions) {
        logger.warn(exclusion);
    }
}

function readStripValues(stripTracks: readonly Track[]): LiveAutomationWriterPass['inputs']['strips'] {
    const project = trackStore.value?.tracks ?? [];
    const { soloGatedTrackIds, directOutputMutedTrackIds } = resolveNativeLiveSoloState({
        projectTracks: project,
        stripTracks,
        soloMode: soloModeStore.value?.soloMode ?? 'sip',
        sidechainRoutes: sidechainStore.value?.routes,
    });
    return new Map(
        currentStripTracks(stripTracks).map((track) => {
            const activeVca = findActiveVcaTrack(track.vcaGroupId, project);
            const entry: {
                multiplier: number;
                gain: number;
                muted: boolean;
                soloGated: boolean;
                directOutputMuted?: boolean;
                soloed?: boolean;
                soloSafe?: boolean;
                vcaId?: string | null;
            } = {
                multiplier: 1,
                gain: track.gain,
                muted: track.disabled || track.muted,
                soloGated: soloGatedTrackIds.has(track.id),
                soloed: !track.disabled && track.soloed,
                soloSafe: track.kind === 'master' || track.soloSafe,
                vcaId: activeVca ? activeVca.id : null,
            };
            if (directOutputMutedTrackIds.has(track.id)) {
                entry.directOutputMuted = true;
            }
            return [track.id, entry];
        })
    );
}

function readVcaValues(stripTracks: readonly Track[]): NonNullable<LiveAutomationWriterPass['inputs']['vcas']> {
    const project = trackStore.value?.tracks ?? [];
    const assignedVcaIds = new Set<string>();
    for (const strip of currentStripTracks(stripTracks)) {
        if (!strip.disabled && strip.vcaGroupId) {
            assignedVcaIds.add(strip.vcaGroupId);
        }
    }
    const vcas = new Map<string, { name: string; gain: number; muted: boolean; soloed: boolean }>();
    for (const track of project) {
        if (track.kind !== 'vca' || track.disabled) {
            continue;
        }
        vcas.set(track.id, {
            name: track.name,
            gain: Number.isFinite(track.gain) && track.gain >= 0 ? track.gain : 1,
            muted: track.muted,
            soloed: track.soloed && assignedVcaIds.has(track.id),
        });
    }
    return vcas;
}

function readSendLevels(
    installedSends: readonly AudioGraphAddSendCommand[]
): LiveAutomationWriterPass['inputs']['sendLevels'] {
    const tracks = new Map((trackStore.value?.tracks ?? []).map((track) => [track.id, track]));
    const levels = new Map<AudioGraphAddSendCommand, number>();
    for (const installed of installedSends) {
        const source = tracks.get(installed.trackId);
        const destination = tracks.get(installed.busId);
        const send = source?.sends.find((row) => row.busId === installed.busId);
        if (destination?.kind === 'bus' && send && send.preFader === (installed.tap === 'pre-fader')) {
            levels.set(installed, send.level);
        }
    }
    return levels;
}

function readSendSoloGates(
    stripTracks: readonly Track[],
    installedSends: readonly AudioGraphAddSendCommand[]
): NonNullable<LiveAutomationWriterPass['inputs']['sendSoloGates']> {
    const projectTracks = trackStore.value?.tracks ?? [];
    const { allowedSendBusIdsByTrackId } = resolveNativeLiveSoloState({
        projectTracks,
        stripTracks,
        soloMode: soloModeStore.value?.soloMode ?? 'sip',
        sidechainRoutes: sidechainStore.value?.routes,
    });
    const gates = new Map<AudioGraphAddSendCommand, boolean>();
    for (const installed of installedSends) {
        const allowed = allowedSendBusIdsByTrackId.get(installed.trackId);
        gates.set(installed, allowed !== undefined && !allowed.has(installed.busId));
    }
    return gates;
}

function unacceptedHolds(previous: LiveAutomationWriterPass | null): readonly AudioGraphParameterTarget[] {
    if (!previous) {
        return [];
    }
    const { inputs } = previous;
    if (inputs.revision === inputs.acceptedRevision) {
        return inputs.inheritedHolds;
    }
    const reference = inputs.readTargets(inputs.referenceSpan);
    const loop = inputs.loopSpan ? inputs.readTargets(inputs.loopSpan) : [];
    const fresh = [...reference, ...loop].filter((slot) => slot.writes.length > 0);
    const oldTargets = [...inputs.reference];
    if (previous.loopTargets) {
        oldTargets.push(...previous.loopTargets);
    }
    const old = oldTargets.filter((slot) => slot.writes.length > 0);
    const changed = [...old, ...fresh]
        .filter((slot) => {
            const key = liveAutomationTargetKey(slot.target);
            return (
                JSON.stringify(
                    old.filter((row) => liveAutomationTargetKey(row.target) === key).map((row) => row.writes)
                ) !==
                JSON.stringify(
                    fresh.filter((row) => liveAutomationTargetKey(row.target) === key).map((row) => row.writes)
                )
            );
        })
        .map((slot) => slot.target);
    return [
        ...new Map(
            [...inputs.inheritedHolds, ...changed].map((target) => [liveAutomationTargetKey(target), target])
        ).values(),
    ];
}

function seekCanceledSendTargets(
    previous: LiveAutomationWriterPass | null,
    seekFrame: number | null
): readonly AudioGraphParameterTarget[] {
    if (!previous || seekFrame === null) {
        return [];
    }
    return previous.targets
        .filter(
            ({ target, queued }) =>
                target.kind === 'track-send-level' && queued.some((stamp) => stamp.startFrame >= seekFrame)
        )
        .map(({ target }) => target);
}

type WriterInputs = LiveAutomationWriterPass['inputs'];

function hasPendingSeedControls(
    inheritedHolds: WriterInputs['inheritedHolds'],
    inheritedStripControls: NonNullable<WriterInputs['inheritedStripControls']>,
    inheritedVcaControls: NonNullable<WriterInputs['inheritedVcaControls']>,
    inheritedSendSoloGates: NonNullable<WriterInputs['inheritedSendSoloGates']>
): boolean {
    return (
        inheritedHolds.length > 0 ||
        inheritedStripControls.length > 0 ||
        inheritedVcaControls.length > 0 ||
        inheritedSendSoloGates.length > 0
    );
}

function seedRebasedInputs(
    inputs: WriterInputs,
    stripTracks: readonly Track[],
    installedSends: readonly AudioGraphAddSendCommand[],
    hasPending: boolean
): Pick<WriterInputs, 'revision' | 'strips' | 'vcas' | 'sendLevels' | 'sendSoloGates'> {
    if (inputs.revision !== inputs.acceptedRevision) {
        return {
            revision: 1,
            strips: inputs.strips,
            vcas: inputs.vcas ?? readVcaValues(stripTracks),
            sendLevels: inputs.sendLevels,
            sendSoloGates: inputs.sendSoloGates ?? readSendSoloGates(stripTracks, installedSends),
        };
    }
    return {
        revision: hasPending ? 1 : 0,
        strips: readStripValues(stripTracks),
        vcas: readVcaValues(stripTracks),
        sendLevels: inputs.sendLevels,
        sendSoloGates: readSendSoloGates(stripTracks, installedSends),
    };
}

function seedInputBaselines({
    previous,
    stripTracks,
    installedSends = [],
    inheritedHolds,
    inheritedStripControls,
    inheritedVcaControls,
    inheritedSendSoloGates,
}: Readonly<{
    previous: LiveAutomationWriterPass | null;
    stripTracks: readonly Track[];
    installedSends?: readonly AudioGraphAddSendCommand[];
    inheritedHolds: WriterInputs['inheritedHolds'];
    inheritedStripControls: NonNullable<WriterInputs['inheritedStripControls']>;
    inheritedVcaControls: NonNullable<WriterInputs['inheritedVcaControls']>;
    inheritedSendSoloGates: NonNullable<WriterInputs['inheritedSendSoloGates']>;
}>): Pick<WriterInputs, 'revision' | 'strips' | 'vcas' | 'sendLevels' | 'sendSoloGates'> {
    const hasPending = hasPendingSeedControls(
        inheritedHolds,
        inheritedStripControls,
        inheritedVcaControls,
        inheritedSendSoloGates
    );
    if (!previous) {
        return {
            revision: hasPending || installedSends.length > 0 ? 1 : 0,
            strips: readStripValues(stripTracks),
            vcas: readVcaValues(stripTracks),
            sendLevels: new Map(installedSends.map((send) => [send, send.level])),
            sendSoloGates: new Map(installedSends.map((send) => [send, send.soloGated ?? false])),
        };
    }
    return seedRebasedInputs(previous.inputs, stripTracks, installedSends, hasPending);
}

function observeInputs(pass: LiveAutomationWriterPass): void {
    const epoch = nativeLiveAutomationWriter.epoch;
    const backend = nativeLiveGraphSession.backend;
    const changed = () => {
        if (
            nativeLiveAutomationWriter.pass === pass &&
            nativeLiveAutomationWriter.epoch === epoch &&
            nativeLiveGraphSession.backend === backend
        ) {
            pass.inputs.revision += 1;
        }
    };
    pass.inputs.observers = [
        automationStore.subscribe(changed),
        modulationStore.subscribe(changed),
        trackStore.subscribe(changed),
        soloModeStore.subscribe(changed),
        sidechainStore.subscribe(changed),
    ];
}

function collectInheritedOnArm(
    previousPass: LiveAutomationWriterPass | null,
    activeVcas: ReadonlyMap<string, LiveVcaValues>,
    seekFrame: number | null
): Readonly<{
    inheritedHolds: readonly AudioGraphParameterTarget[];
    inheritedStripControls: NonNullable<WriterInputs['inheritedStripControls']>;
    inheritedVcaControls: NonNullable<WriterInputs['inheritedVcaControls']>;
    inheritedSendSoloGates: NonNullable<WriterInputs['inheritedSendSoloGates']>;
}> {
    if (previousPass === null) {
        nativeLiveAutomationWriter.appliedVcas = new Map(activeVcas);
    }
    const inheritedHolds = [
        ...unacceptedHolds(previousPass),
        ...seekCanceledSendTargets(previousPass, seekFrame),
    ].filter((target) => target.kind !== 'vca-fader' || activeVcas.has(target.vcaId));
    const inheritedStripControls = previousPass?.inputs.inheritedStripControls ?? [];
    const inheritedVcaControls = (previousPass?.inputs.inheritedVcaControls ?? []).filter((entry) =>
        activeVcas.has(entry.vcaId)
    );
    const inheritedSendSoloGates = previousPass?.inputs.inheritedSendSoloGates ?? [];
    return { inheritedHolds, inheritedStripControls, inheritedVcaControls, inheritedSendSoloGates };
}

function carryActiveEntryTargets(
    previousPass: LiveAutomationWriterPass | null,
    targets: LiveAutomationWriterTarget[],
    activeVcas: ReadonlyMap<string, LiveVcaValues>,
    seekFrame: number | null
): LiveAutomationWriterTarget[] {
    if (previousPass === null) {
        return targets;
    }
    carryQueuedStamps(previousPass.targets, targets, seekFrame);
    // Drop any carried vca-fader slots whose VCA was removed/disabled before re-arm.
    return targets.filter((slot) => slot.target.kind !== 'vca-fader' || activeVcas.has(slot.target.vcaId));
}

export function armNativeLiveAutomationWriter(input: ArmNativeLiveAutomationWriterInput): void {
    const previousPass = nativeLiveAutomationWriter.pass;
    for (const dispose of previousPass?.inputs.observers ?? []) {
        dispose();
    }
    const installedSends = previousPass?.installedSends ?? input.installedSends;
    const projectionInput = { ...input, installedSends };
    const seekFrame = input.seek ? secondsToFrames(input.positionSeconds, input.sampleRate) : null;
    const activeVcas = readVcaValues(input.stripTracks);
    const { inheritedHolds, inheritedStripControls, inheritedVcaControls, inheritedSendSoloGates } =
        collectInheritedOnArm(previousPass, activeVcas, seekFrame);
    const spans = passSpans(input);
    const entry = readSpan(projectionInput, spans.entry);
    const loop = spans.loop ? readSpan(projectionInput, spans.loop) : null;
    reportExclusions(entry.exclusions);
    const entryTargets = carryActiveEntryTargets(previousPass, entry.targets, activeVcas, seekFrame);

    nativeLiveAutomationWriter.epoch += 1;
    // Any arm answers a re-read the outgoing pass owed: this one re-projects
    // the whole world, so a request still standing would make the next feed
    // reading re-arm again for a device this pass already carries.
    nativeLiveAutomationWriter.pendingRearm = null;
    nativeLiveAutomationWriter.pass = {
        inputs: {
            ...seedInputBaselines({
                previous: previousPass,
                stripTracks: input.stripTracks,
                installedSends,
                inheritedHolds,
                inheritedStripControls,
                inheritedVcaControls,
                inheritedSendSoloGates,
            }),
            acceptedRevision: 0,
            referenceSpan: spans.entry,
            loopSpan: spans.loop,
            reference: entryTargets,
            readTargets: (span) =>
                readSpan({ ...projectionInput, stripTracks: currentStripTracks(input.stripTracks) }, span).targets,
            readStrips: () => readStripValues(input.stripTracks),
            readVcas: () => readVcaValues(input.stripTracks),
            readSendLevels: () => readSendLevels(installedSends ?? []),
            readSendSoloGates: () => readSendSoloGates(input.stripTracks, installedSends ?? []),
            pending: null,
            inheritedHolds,
            inheritedStripControls,
            inheritedVcaControls,
            inheritedSendSoloGates,
            observers: [],
        },
        stripTracks: input.stripTracks,
        installedSends,
        sampleRate: input.sampleRate,
        programmeEndSeconds: input.programmeEndSeconds,
        entrySeconds: input.positionSeconds,
        provenAfterBatch: input.provenAfterBatch,
        looping: loop !== null,
        targets: entryTargets,
        loopTargets: loop?.targets ?? null,
        lastLoopWraps: null,
        // The floor every wrap's `last_wrap_frame` provably passes: the loop
        // end frame, which `advance_playhead`'s `next >= end` bounds it below
        // by. `null` when nothing wraps, which silences the seam half.
        wrapFloorFrame: spans.loop ? secondsToFrames(spans.loop.endSeconds, input.sampleRate) : null,
        standingRefusalReported: false,
        saturatedGroups: new Set(),
    };
    observeInputs(nativeLiveAutomationWriter.pass);

    void pumpNativeLiveAutomationWriter({
        positionSeconds: input.positionSeconds,
        loopWraps: null,
        batchesApplied: null,
        writerEpoch: nativeLiveAutomationWriter.epoch,
    });
}
