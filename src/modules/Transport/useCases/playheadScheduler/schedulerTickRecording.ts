import { logger } from '#/infra/logger/appLogger';
import { activeRecordingRef, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import {
    captureRecordingCommitRetirement,
    commitRecording,
    discardRecording,
    stageRecordingTake,
    startRecording,
    updateClip,
} from '#/modules/Arrangement/useCases';
import { cacheAudioBuffer, getCompensationDelay, startAudioRecording } from '#/modules/AudioEngine/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { beatAtSecondsFromAnchor, secondsBetweenBeats } from '../../models/TempoMap';
import { type TransportState } from '../../models/TransportState';
import { updateTransportState } from '../../repositories/transport/updateTransportState';
import { playheadClockRef } from '../../stores/playheadClockRef';
import { playheadWrapCountRef } from '../../stores/playheadWrapCountRef';
import { tempoMapStore } from '../../stores/tempoMapStore';
import { transportStore } from '../../stores/transportStore';
import { commitRecoveredAudioRecording } from '../transportControls/commitRecoveredAudioRecording';
import { createAutomaticPunchEnding } from '../transportControls/createAutomaticPunchEnding';
import { createRecordingCaptureClocks } from '../transportControls/createRecordingCaptureClocks';
import { isTakeTargetTrack } from '../transportControls/isTakeTargetTrack';
import { recordingLifecycle } from '../transportControls/recordingLifecycle';

import { closeAutomaticPunch } from './closeAutomaticPunch';
import { initialEmissionRetirements } from './initialEmissionRetirements';
import { nativeRecordingEntry } from './nativeRecordingEntry';
import { opensPunchIn } from './opensPunchIn';
import { schedulerSession } from './schedulerSession';
import {
    type SchedulerRecordingOutcome,
    type SchedulerRuntime,
    type SchedulerTickContext,
} from './schedulerSessionContext';

/**
 * Stage the wrap take for every armed track with a clip that is actively
 * recording. Both loop-wrap paths share it — the late wrap (playhead crossed
 * loopEnd this tick) and the scheduled seam (#4656, one look-ahead earlier) —
 * because the takes are pass spans, not playhead reads: each names the
 * recording clip and its [loopStart, loopEnd) slice, so staging them at the
 * horizon instead of the crossing changes when they appear, not what they
 * contain.
 */
function stageLoopWrapTakes(
    current: TransportState,
    passEndContextSeconds: number,
    boundary: {
        planned?: boolean;
        endBeat?: number;
        nextPassStartBeat?: number;
        deferredClock?: boolean;
        laterClosedPasses?: number;
    } = {},
    kinds: 'all' | 'audio' | 'midi' = 'all'
): Array<NonNullable<ReturnType<typeof stageRecordingTake>>> {
    const finalizeClocks: Array<NonNullable<ReturnType<typeof stageRecordingTake>>> = [];
    // A punch can open or close inside this tick; its entry snapshot is stale.
    // The owner ref records exactly which clips still cross this boundary.
    const recordingClipIds = new Set(activeRecordingRef.current);
    if (recordingClipIds.size === 0) {
        return finalizeClocks;
    }
    const armedTracks = trackStore.value?.tracks.filter((time) => time.armed) ?? [];
    for (const track of armedTracks) {
        if ((kinds === 'audio' && track.kind !== 'audio') || (kinds === 'midi' && track.kind === 'audio')) {
            continue;
        }
        // The take must reference the clip that is actually recording
        // this pass. A synthesized clipId matches no clip in the
        // store, and comp resolution silently skips a take whose
        // clip lookup fails — so loop-recorded takes never reached
        // the comp at all. One clip records across every pass until
        // stopRecording; each wrap take names that clip.
        const recordingClip = track.clips.find((clip) => recordingClipIds.has(clip.id));
        if (!recordingClip) {
            continue;
        }
        const lane = takeLaneStore.value?.lanes.find((length) => length.trackId === track.id);
        const takeNum = (lane?.takes.length ?? 0) + 1;
        // Each pass needs its own identity inside the one
        // continuously recorded clip: every wrap take names the
        // same clipId and bounds, so without a per-take source
        // offset comp resolution would read the first pass's PCM
        // for every take. The initial take (from `startRecording`)
        // is pass 1 at the clip origin; each take already minted
        // for THIS recording marks one more completed pass.
        //
        // Pass 1's media span depends on where recording began:
        // started before the loop, the run-up precedes it, so pass 1
        // begins `loopStart - clip.startBeat` into the buffer and
        // spans a full loop length; started inside the loop, there
        // is no run-up and the first pass is short — it ends when
        // the playhead wraps at loopEnd, so its media length is
        // `loopEnd - clip.startBeat` and pass 2 begins right after
        // it. Later passes always span the full loop length. The
        // offset stays relative to the clip's media origin, which
        // is why the finalization-time latency shift of
        // `clip.startBeat` cannot invalidate it.
        const priorPassTakes = lane?.takes.filter((take) => recordingClipIds.has(take.clipId)).length ?? 0;
        const passIndex = Math.max(0, priorPassTakes - 1);
        const loopLength = current.loopEnd - current.loopStart;
        const runUpBeats = Math.max(0, current.loopStart - recordingClip.startBeat);
        const startedInsideLoop =
            recordingClip.startBeat > current.loopStart && recordingClip.startBeat < current.loopEnd;
        const firstPassStart = runUpBeats;
        const firstPassLength = startedInsideLoop ? current.loopEnd - recordingClip.startBeat : loopLength;
        const sourceOffsetBeats =
            firstPassStart + (passIndex === 0 ? 0 : firstPassLength + (passIndex - 1) * loopLength);
        // Every wrap take is provisional: the whole recording — audio
        // or MIDI — commits as the one entry its terminal callback (or
        // `stopRecording`) opens rather than one entry per pass.
        const stagedTake: Parameters<typeof stageRecordingTake>[0] = {
            trackId: track.id,
            clipId: recordingClip.id,
            name: `Take ${takeNum}`,
            startBeat: current.loopStart,
            endBeat: boundary.endBeat ?? current.loopEnd,
            sourceOffsetBeats,
            plannedPassEnd: boundary.planned,
            nextPassStartBeat: boundary.nextPassStartBeat,
            passEndContextSeconds: boundary.deferredClock ? undefined : passEndContextSeconds,
        };
        if (track.kind === 'midi') {
            stagedTake.recordingPassIndex = passIndex;
            // A MIDI pass has no capture clock to cancel a planned end, so the
            // wrap count names the pass each boundary closes: the one still
            // sounding for a planned seam, which counts its wrap when its
            // instant arrives, else the one just counted. A seam replanned by
            // an edit, a jump or a loop edit may close a pass whose take the
            // look-ahead already staged; that take is retimed, never doubled.
            const countedPasses = playheadWrapCountRef.current - activeRecordingRef.startWrapCount;
            // A late wrap that crossed several seams counted them all before
            // staging its passes in order, so the earlier ones close the
            // passes before the last counted.
            let closedPassIndex = countedPasses;
            if (!boundary.planned) {
                closedPassIndex = countedPasses - 1 - (boundary.laterClosedPasses ?? 0);
            }
            const stagedPassTake = lane?.takes.find(
                (take) =>
                    take.clipId === recordingClip.id &&
                    take.sourceOffsetBeats !== undefined &&
                    take.recordingPassIndex === closedPassIndex
            );
            if (stagedPassTake) {
                stagedTake.replacedTakeId = stagedPassTake.id;
                stagedTake.recordingPassIndex = closedPassIndex;
            }
        }
        const finalizeClock = stageRecordingTake(stagedTake);
        if (boundary.deferredClock && finalizeClock) {
            finalizeClocks.push(finalizeClock);
        }
    }
    return finalizeClocks;
}

export const schedulerTickRecording = {
    stageLoopWrapTakes,
    emitRecordingAndPunch,
};

function emitRecordingAndPunch(
    runtime: SchedulerRuntime,
    tick: SchedulerTickContext
): SchedulerRecordingOutcome | null | Promise<SchedulerRecordingOutcome | null> {
    const { cancellation, ctx } = runtime;
    const {
        browserCapture,
        captureRead,
        changes,
        current,
        currentTempo,
        dyingTickStartPosition,
        initial,
        newPosition,
        now,
        publishedBeat,
        seam,
        tickStartPosition,
    } = tick;
    const recordingAdmissions: Promise<unknown>[] = [];
    const initialRecordingAnchors: Array<{ contextSeconds: number; songSeconds: number }> = [];
    let openedRecording = false;
    // On a scheduled-seam tick the audible transport is still finishing the
    // dying pass, so the punch checks scan its position — the same window a
    // non-seam tick would scan — rather than the incoming pass's
    // negative-phase position. And because no later tick ever revisits the
    // dying pass's last look-ahead band, a punch-out the dying pass reaches
    // before the seam instant is due at the seam instant itself.
    const punchScanBeat = seam ? seam.passPosition : newPosition;
    let punchScanWindowStart = tickStartPosition;
    if (seam && !seam.afterLateWrap) {
        punchScanWindowStart = dyingTickStartPosition;
    }
    if (opensPunchIn(current, punchScanBeat)) {
        openedRecording = true;
        schedulerSession.punchRecordingActive = true;
        // Anchor the punched clip where capture actually begins. The tick is
        // already up to one grain past the region start when the crossing is
        // detected, so `punchInBeat` is the right anchor when the transport
        // rolled across it during this tick. When playback *started* inside
        // the region the capture begins at the entry beat instead, and
        // anchoring at `punchInBeat` would displace the take backwards by
        // the whole distance already covered, leaving the tail silent.
        // `punchScanWindowStart` is the scanned pass's own window opening
        // beat, so the max of the two is the first beat this recording can
        // contain. `startRecording`'s default (the transport store's
        // playhead) is wrong on both paths — nothing writes it during
        // playback.
        const punchAnchorBeat = Math.max(current.punchInBeat, punchScanWindowStart);
        const captureClocks = createRecordingCaptureClocks(
            ctx,
            (beat) =>
                secondsBetweenBeats(
                    tempoMapStore.value?.changes ?? [],
                    0,
                    beat,
                    transportStore.value?.tempo ?? current.tempo
                ),
            undefined,
            true
        );
        const openingContextSeconds = now;
        const punch = createAutomaticPunchEnding(
            current.punchOutBeat,
            () => {
                if (initial && runtime.initialSchedulingAnchor === undefined) {
                    return null;
                }
                return {
                    beat: punchAnchorBeat,
                    contextSeconds:
                        (initial ? runtime.initialSchedulingAnchor! : openingContextSeconds) +
                        secondsBetweenBeats(changes, publishedBeat, punchAnchorBeat, current.tempo),
                };
            },
            captureClocks
        );
        schedulerSession.automaticPunch?.dispose();
        schedulerSession.automaticPunch = punch;
        let clips: ReturnType<typeof startRecording>;
        let nativeEntry: ReturnType<typeof nativeRecordingEntry> | null = null;
        if (
            captureRead.carrier === 'native' &&
            captureRead.status === 'available' &&
            captureRead.snapshot.forwardAuthorized !== false
        ) {
            nativeEntry = nativeRecordingEntry(captureRead.snapshot);
        }
        try {
            if (browserCapture) {
                if (initial) {
                    clips = startRecording(
                        punchAnchorBeat,
                        () => runtime.initialSchedulingAnchor ?? null,
                        undefined,
                        punch.read
                    );
                } else {
                    clips = startRecording(punchAnchorBeat, undefined, undefined, punch.read);
                }
            } else {
                clips = startRecording(punchAnchorBeat, undefined, nativeEntry, punch.read);
            }
        } catch (error) {
            captureClocks.dispose();
            punch.dispose();
            schedulerSession.automaticPunch = null;
            schedulerSession.punchRecordingActive = false;
            throw error;
        }
        updateTransportState({ isRecording: true });

        captureClocks.register();
        // Only tracks `startRecording` opened a take on capture: a frozen
        // armed track is no take target, so it never asks for the input.
        const armedTracks = trackStore.value?.tracks.filter(isTakeTargetTrack) ?? [];
        for (const track of armedTracks) {
            if (track.kind === 'midi') {
                const recClip = clips.find((context) => context.trackId === track.id);
                if (recClip) {
                    captureRecordingCommitRetirement(recClip.id);
                    // Input-latency compensation shifts a recorded note
                    // earlier by the round-trip time. With the clip origin
                    // sitting exactly on the anchor, a note played on the
                    // punch downbeat has nowhere to go: the clip-relative
                    // beat clamps at 0 and the note is stored uncompensated,
                    // late by the round trip, unrecoverably. A media lead-in
                    // of the same size moves the clip's media origin earlier
                    // (`origin = startBeat - midiOffsetBeats`) while leaving
                    // `startBeat` on the punch point, so the compensation is
                    // representable and the clip still begins where the user
                    // asked. Derived exactly as the manual record path does
                    // (handleWebMidiNoteOff), so both agree on the origin.
                    const totalLatencySec =
                        (ctx.baseLatency || 0) + (ctx.outputLatency || 0) + getCompensationDelay(track.id);
                    const leadInBeats = (totalLatencySec * currentTempo) / 60;
                    if (leadInBeats > 0) {
                        updateClip(recClip.id, (clip) => ({ ...clip, midiOffsetBeats: leadInBeats }));
                    }
                }
            }
            if (track.kind === 'audio') {
                const recClip = clips.find((context) => context.trackId === track.id);
                const retireCommit = recClip ? captureRecordingCommitRetirement(recClip.id) : () => {};
                const latencySeconds =
                    (ctx.baseLatency || 0) + (ctx.outputLatency || 0) + getCompensationDelay(track.id);
                const captureClock = captureClocks.create(track.id, latencySeconds);
                if (recClip) {
                    captureClock.bind(recClip.id);
                }
                function ownsCapture(): boolean {
                    return captureClocks.isOwnerCurrent() && captureClock.nativeHistory.isOwnerCurrent();
                }
                const captureAnchor = recClip &&
                    (browserCapture || nativeEntry) && {
                        provisionalStartBeat: recClip.startBeat,
                        songSeconds: secondsBetweenBeats(
                            changes,
                            0,
                            nativeEntry?.beat ?? playheadClockRef.beat,
                            current.tempo
                        ),
                        contextSeconds: nativeEntry?.contextSeconds ?? playheadClockRef.audioTimeSeconds,
                        latencySeconds:
                            (ctx.baseLatency || 0) + (ctx.outputLatency || 0) + getCompensationDelay(track.id),
                    };
                if (initial && browserCapture && captureAnchor) {
                    initialRecordingAnchors.push(captureAnchor);
                }
                // A start that never opened retires its provisional clip.
                // When that leaves this punch pass with no live capture,
                // REC goes dark so Record arms again instead of stopping.
                // `punchRecordingActive` stays set, so later ticks inside
                // the region do not reopen the punch (and ask for the
                // input again); the punch-out retires it as before. A
                // pass a stop, seek or punch-out already closed has no
                // active clips left, and its REC is not this start's to
                // touch.
                function retireUnstartedCapture(): void {
                    if (!recClip) {
                        return;
                    }
                    const passStillOpen = activeRecordingRef.current.includes(recClip.id);
                    discardRecording(recClip.id);
                    if (passStillOpen && activeRecordingRef.current.length === 0) {
                        updateTransportState({ isRecording: false });
                    }
                }
                const recordingStopsAtAdmission = recordingLifecycle.recordingStopCount;
                const admission = Promise.resolve(
                    startAudioRecording(
                        track.id,
                        (result) => {
                            captureClocks.remove(track.id);
                            if (!ownsCapture()) {
                                retireCommit();
                                notifyUser(
                                    'Punch-in recording stopped — the take was not kept on this branch.',
                                    'warning'
                                );
                                return;
                            }
                            if (result.kind === 'failed') {
                                retireCommit();
                                // A capture that dies mid-punch (ring overrun,
                                // worker crash, a WAV that never decoded) must
                                // not strand an empty provisional clip on the
                                // arrangement or stay silent about it (#4265).
                                notifyUser('Punch-in recording failed — the partial take was discarded.', 'error');
                                if (recClip) {
                                    discardRecording(recClip.id);
                                }
                                return;
                            }
                            const { buffer } = result;
                            const bufferId = `rec-${crypto.randomUUID()}`;
                            cacheAudioBuffer({ buffer, bufferId });
                            const sampleZeroContextSeconds = result.sampleZeroContextFrame / result.sampleRate;
                            if (captureClock.nativeOwned || !captureClock.frozen) {
                                captureClock.freeze(sampleZeroContextSeconds, buffer.duration);
                            }
                            if (
                                recClip &&
                                captureClock.nativeOwned &&
                                (!captureClock.nativeHistory.isProjectionKnown() || !captureClock.relocation)
                            ) {
                                void commitRecoveredAudioRecording(
                                    { ...recClip, audioBufferId: bufferId },
                                    beatAtSecondsFromAnchor(changes, 0, buffer.duration, current.tempo),
                                    ownsCapture
                                );
                                return;
                            }
                            if (recClip) {
                                // The punched clip is finalized by the punch-out
                                // `stopRecording`, so the commit carries the live
                                // clip with only its media reference attached —
                                // and it is the recording's single history entry.
                                const liveClip = trackStore.value?.tracks
                                    .flatMap((time) => time.clips)
                                    .find((clip) => clip.id === recClip.id);
                                const finalizedClip = liveClip ?? recClip;
                                const recordedClip = { ...finalizedClip, audioBufferId: bufferId };
                                // Sample zero belongs to the producer's clock.
                                // The callback can arrive after a wrap, tempo
                                // edit, or stop has replaced the published pair.
                                const occurrence = captureClock.relocation ?? captureAnchor;
                                if (!occurrence) {
                                    void commitRecoveredAudioRecording(
                                        { ...recClip, audioBufferId: bufferId },
                                        beatAtSecondsFromAnchor(changes, 0, buffer.duration, current.tempo),
                                        ownsCapture
                                    );
                                    return;
                                }
                                const capture = {
                                    provisionalStartBeat: captureAnchor
                                        ? captureAnchor.provisionalStartBeat
                                        : finalizedClip.startBeat,
                                    sourceContextOriginSeconds:
                                        result.sampleZeroContextFrame / result.sampleRate - latencySeconds,
                                    mediaOriginSeconds:
                                        occurrence.songSeconds +
                                        sampleZeroContextSeconds -
                                        occurrence.contextSeconds -
                                        latencySeconds,
                                };
                                // The user-facing stop awaits this through the
                                // lifecycle; the scheduler itself never blocks on
                                // it. A failed commit retires the provisional
                                // result rather than leaving it with no entry,
                                // and says so the way the punch capture-failure
                                // sibling does.
                                recordingLifecycle.trackCommit(
                                    commitRecording(
                                        recordedClip,
                                        { ...capture, sourceDurationSeconds: buffer.duration },
                                        { shouldExecute: ownsCapture }
                                    ).catch((error: unknown) => {
                                        if (
                                            error instanceof Error &&
                                            error.name === 'RecordingCommitOwnershipRefusal'
                                        ) {
                                            notifyUser(
                                                'Recording changed while it was finishing; your current edit was kept.',
                                                'warning'
                                            );
                                            return;
                                        }
                                        if (error instanceof Error && error.name === 'RecordingRootMovedRefusal') {
                                            notifyUser(
                                                'Punch-in recording stopped — the take was not kept on this branch.',
                                                'warning'
                                            );
                                            return;
                                        }
                                        logger.error(new Error('Punch-in recording commit failed', { cause: error }));
                                        if (ownsCapture()) {
                                            notifyUser(
                                                'Punch-in recording failed — the take was discarded. Try recording again.',
                                                'error'
                                            );
                                            discardRecording(recordedClip.id);
                                        } else {
                                            notifyUser(
                                                'Punch-in recording failed — the take was not kept on this branch.',
                                                'error'
                                            );
                                        }
                                    })
                                );
                            }
                        },
                        track.inputId,
                        captureClock.setReader
                    )
                )
                    .then((started) => {
                        if (started) {
                            return undefined;
                        }
                        // A refused start never runs the terminal, so its
                        // provisional clip and take would be left with no
                        // buffer and no history entry (#4265). The recorder
                        // resolves `false` only when a stop moved its start
                        // generation or the track is already recording; an
                        // input that failed to open rejects into the `.catch`
                        // below (#6009).
                        captureClocks.remove(track.id);
                        retireCommit();
                        initialEmissionRetirements.defer(() => {
                            if (ownsCapture()) {
                                retireUnstartedCapture();
                            }
                        });
                        return undefined;
                    })
                    .catch((error: unknown) => {
                        captureClocks.remove(track.id);
                        retireCommit();
                        logger.error(new Error('Punch-in audio recording failed to start', { cause: error }));
                        // Decided when the failure arrives: a start whose
                        // recording a stop gesture closed after it was
                        // admitted (Pause, Stop, Record off, or a seek while
                        // recording) stays quiet, even once the musician is
                        // rolling again. A punch-out, a loop wrap or a
                        // runtime repair closes nothing through that route,
                        // so the musician is told. After a seek, only a
                        // pass the seek lands inside opens a start that can
                        // report.
                        const stoppedByMusician = recordingLifecycle.recordingStopCount !== recordingStopsAtAdmission;
                        initialEmissionRetirements.defer(() => {
                            if (!ownsCapture()) {
                                return;
                            }
                            if (!stoppedByMusician) {
                                notifyUser('Punch-in recording failed to start — the take was discarded.', 'error');
                            }
                            retireUnstartedCapture();
                        });
                    });
                if (initial) {
                    recordingAdmissions.push(admission);
                }
            }
        }
    }
    const punch = schedulerSession.automaticPunch;
    if (schedulerSession.punchRecordingActive && punch?.ready()) {
        return closeAutomaticPunch(punch, cancellation.isCurrent).then(() => {
            if (!cancellation.isCurrent()) {
                return null;
            }
            return { recordingAdmissions, initialRecordingAnchors, openedRecording };
        });
    }

    return { recordingAdmissions, initialRecordingAnchors, openedRecording };
}
