import { admitRecordingCaptureClock } from '#/modules/Arrangement/useCases';
import { createNativeRecordingCaptureClock, type startAudioRecording } from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { playheadClockRef } from '../../stores/playheadClockRef';
import { nativeRecordingEntry } from '../playheadScheduler/nativeRecordingEntry';
import { schedulerSession } from '../playheadScheduler/schedulerSession';

import {
    createNativeRecordingCaptureHistory,
    type NativeCaptureBoundary,
    type NativeCaptureSnapshot,
} from './nativeRecordingCaptureHistory';
import { recordingLifecycle, type CaptureTempoSnapshot } from './recordingLifecycle';

type CaptureRelocation = {
    contextSeconds: number;
    songSeconds: number;
    effectiveFromContextSeconds?: number;
    tempoSnapshot?: CaptureTempoSnapshot;
};
type CaptureClock = {
    bind: (clipId: string) => void;
    admitFirst: (sampleZeroContextSeconds: number, sourceDurationSeconds?: number) => void;
    nativeHistory: ReturnType<typeof createNativeRecordingCaptureHistory>;
    requestedContextSeconds: number;
    nativePending: boolean;
    nativeOwned: boolean;
    admissionContextSeconds: number | null;
    sampleZeroContextSeconds: number | null;
    latencySeconds: number;
    readStart: Parameters<NonNullable<Parameters<typeof startAudioRecording>[3]>>[0] | null;
    readProgress: Parameters<NonNullable<Parameters<typeof startAudioRecording>[3]>>[0] | null;
    relocation: CaptureRelocation | null;
    /** Context instants of loop wraps and follow-action jumps (both omit `effectiveFromContextSeconds`). */
    discontinuityAtContextSeconds: number[];
    pendingRelocations: CaptureRelocation[];
    frozen: boolean;
    freeze: (sampleZeroContextSeconds: number, sourceDurationSeconds?: number) => void;
    setReader: (readStart: NonNullable<CaptureClock['readStart']>) => void;
};
type CaptureClockObserver = Parameters<typeof recordingLifecycle.registerCaptureClock>[0];

function observeSoundedTerminalSeam(context: Pick<AudioContext, 'currentTime'>, observe: CaptureClockObserver): void {
    if (schedulerSession.observeNativeRecordingClock?.()) {
        return;
    }
    // A planned seam sounding after the last tick is an occurrence;
    // a cancelled or still-future seam never is.
    const pending = schedulerSession.pendingSeam;
    if (pending && context.currentTime >= pending.seamAudioTime) {
        observe(pending.destinationBeat, pending.seamAudioTime, true, undefined, pending.destinationSongSeconds);
    }
    observe(playheadClockRef.beat, context.currentTime, false);
}

// Both loop wraps and follow-action jumps omit `effectiveFromContextSeconds`.
// Any such discontinuity between roll start and `sampleZero - latency` puts
// sample zero off the continuous pre-roll trajectory and suppresses trimming.
function noteDiscontinuityRelocation(clock: CaptureClock, relocation: CaptureRelocation): void {
    if (relocation.effectiveFromContextSeconds === undefined) {
        clock.discontinuityAtContextSeconds.push(relocation.contextSeconds);
    }
}

function isAtOrBeforeCaptureTimestamp(
    atContextSeconds: number,
    targetContextSeconds: number,
    ...alsoComparedOperands: number[]
): boolean {
    const tolerance =
        Number.EPSILON *
        4 *
        Math.max(
            1,
            Math.abs(atContextSeconds),
            Math.abs(targetContextSeconds),
            ...alsoComparedOperands.map((operand) => Math.abs(operand))
        );
    return atContextSeconds <= targetContextSeconds + tolerance;
}

/**
 * True when `atContextSeconds` is at or before the latency-adjusted sample-zero
 * cutoff. Capture-clock timestamps cross float64 addition and subtraction (for
 * example `50.2 + 0.2 / 2` vs `50.4 - 0.1`), so the comparison allows four ULPs
 * at the operands' scale.
 */
export function isAtOrBeforeCaptureCutoff(
    atContextSeconds: number,
    sampleZeroContextSeconds: number,
    latencySeconds: number
): boolean {
    return isAtOrBeforeCaptureTimestamp(
        atContextSeconds,
        sampleZeroContextSeconds - latencySeconds,
        sampleZeroContextSeconds,
        latencySeconds
    );
}

function isRelocationEffectiveAt(
    relocation: CaptureRelocation,
    sampleZeroContextSeconds: number,
    latencySeconds: number
): boolean {
    if (relocation.effectiveFromContextSeconds !== undefined) {
        return isAtOrBeforeCaptureTimestamp(relocation.effectiveFromContextSeconds, sampleZeroContextSeconds);
    }
    return isAtOrBeforeCaptureCutoff(relocation.contextSeconds, sampleZeroContextSeconds, latencySeconds);
}

function freezeCaptureClock(
    clock: CaptureClock,
    sampleZeroContextSeconds: number,
    sourceDurationSeconds?: number
): void {
    clock.sampleZeroContextSeconds = sampleZeroContextSeconds;
    clock.admitFirst(sampleZeroContextSeconds, sourceDurationSeconds);
    for (const pending of clock.pendingRelocations) {
        if (
            isRelocationEffectiveAt(pending, sampleZeroContextSeconds, clock.latencySeconds) &&
            (!clock.relocation || pending.contextSeconds >= clock.relocation.contextSeconds)
        ) {
            clock.relocation = pending;
        }
        if (isAtOrBeforeCaptureCutoff(pending.contextSeconds, sampleZeroContextSeconds, clock.latencySeconds)) {
            noteDiscontinuityRelocation(clock, pending);
        }
    }
    clock.pendingRelocations.length = 0;
    clock.readStart = null;
    clock.frozen = true;
}

function admitCapturedRelocation(
    clock: CaptureClock,
    sampleZeroContextSeconds: number,
    relocation: CaptureRelocation | null
): void {
    clock.admitFirst(sampleZeroContextSeconds);
    if (clock.nativePending) {
        return;
    }
    if (relocation && isRelocationEffectiveAt(relocation, sampleZeroContextSeconds, clock.latencySeconds)) {
        clock.relocation = relocation;
        noteDiscontinuityRelocation(clock, relocation);
    }
    clock.freeze(sampleZeroContextSeconds);
}

function queuePendingRelocation(clock: CaptureClock, relocation: CaptureRelocation): void {
    // An unread frame may precede the edit even when its placement
    // anchor is earlier. Admit the epoch only against sample zero.
    // A torn first publication can span several sounded seams and edits.
    // Keep every candidate until sample zero selects its own latest epoch.
    // Equal anchors can have different effective instants; retain their observed order.
    const latest = clock.pendingRelocations.at(-1);
    if (!clock.nativeOwned || !latest || relocation.contextSeconds >= latest.contextSeconds) {
        clock.pendingRelocations.push(relocation);
    }
}

function retainPreAdmissionRelocation(clock: CaptureClock, relocation: CaptureRelocation): void {
    if (!clock.nativeOwned) {
        // Defer browser relocations and discontinuities until freezeCaptureClock
        // knows the exact sampleZeroContextSeconds and latency-adjusted cutoff.
        clock.pendingRelocations.push(relocation);
        return;
    }
    // Before reader admission, as with a stable empty publication,
    // sample zero is still ahead of this sounded occurrence.
    clock.relocation = relocation;
    noteDiscontinuityRelocation(clock, relocation);
    clock.pendingRelocations.length = 0;
}

function retainCaptureRelocation(clock: CaptureClock, relocation: CaptureRelocation | null): void {
    if (!clock.readStart) {
        if (!relocation) {
            return;
        }
        if (relocation.effectiveFromContextSeconds !== undefined) {
            queuePendingRelocation(clock, relocation);
            return;
        }
        retainPreAdmissionRelocation(clock, relocation);
        return;
    }
    const start = clock.readStart();
    if (start.status === 'captured') {
        admitCapturedRelocation(clock, start.contextSeconds, relocation);
        return;
    }
    if (!relocation) {
        return;
    }
    if (start.status === 'retry') {
        queuePendingRelocation(clock, relocation);
        return;
    }
    if (start.status === 'pending') {
        retainPreAdmissionRelocation(clock, relocation);
    }
}

type CaptureEnding = ReturnType<Parameters<typeof admitRecordingCaptureClock>[3]>;
type CaptureContext = Pick<AudioContext, 'currentTime'> & Partial<Pick<AudioContext, 'getOutputTimestamp' | 'state'>>;

/** Each group and input retain their own admission, ending, and producer history. */
class RecordingCaptureClocks {
    private readonly rootIdentity = captureProjectRootIdentity();
    private readonly clocks = new Map<string, CaptureClock>();
    readonly nativeClock = createNativeRecordingCaptureClock({
        identity: this.rootIdentity,
        isCurrent: () => captureProjectRootIdentity() === this.rootIdentity,
    });
    private ended = false;
    private unregisterClock = (): void => {};
    private unregisterEnding = (): void => {};
    private unregisterNative = (): void => {};
    private readonly endings = new Map<CaptureClock, CaptureEnding>();
    private readonly boundClips = new Map<CaptureClock, string>();

    readAutomaticCarrier() {
        return this.readNative();
    }

    isAutomaticEndingSounded(
        ending: NonNullable<CaptureEnding>,
        native: boolean,
        carrier = this.readNative()
    ): boolean {
        if (this.context.currentTime < ending.contextSeconds) {
            return false;
        }
        return (
            !native ||
            (carrier.carrier === 'native' &&
                carrier.status === 'available' &&
                carrier.snapshot.forwardAuthorized !== false &&
                carrier.snapshot.audibleContextSeconds >= ending.contextSeconds)
        );
    }

    private automaticInputEnding(
        clock: CaptureClock,
        outBeat: number,
        ownedEnding: NonNullable<CaptureEnding>,
        carrier: ReturnType<RecordingCaptureClocks['readAutomaticCarrier']>
    ): CaptureEnding | 'refused' | null {
        if (!clock.nativeOwned) {
            return ownedEnding;
        }
        const native = clock.nativeHistory.readAutomaticEnding(outBeat);
        if (native.status === 'refused') {
            return 'refused';
        }
        if (
            native.status !== 'dated' ||
            carrier.carrier !== 'native' ||
            carrier.status !== 'available' ||
            carrier.snapshot.audibleContextSeconds < native.ending.contextSeconds
        ) {
            return null;
        }
        return native.ending;
    }

    readyForAutomaticEnding(outBeat: number, ownedEnding: NonNullable<CaptureEnding>, nativeEnding = false): boolean {
        if (!this.isActiveObserver()) {
            return false;
        }
        const carrier = this.readNative();
        if (this.context.currentTime < ownedEnding.contextSeconds) {
            return false;
        }
        const refusedNative = Array.from(this.clocks.values()).some(
            (clock) => clock.nativeOwned && clock.nativeHistory.projectionState() === 'refused'
        );
        if (
            nativeEnding &&
            !refusedNative &&
            (carrier.carrier !== 'native' ||
                carrier.status !== 'available' ||
                carrier.snapshot.forwardAuthorized === false ||
                carrier.snapshot.audibleContextSeconds < ownedEnding.contextSeconds)
        ) {
            return false;
        }
        for (const clock of this.clocks.values()) {
            if (this.endings.has(clock)) {
                continue;
            }
            const ending = this.automaticInputEnding(clock, outBeat, ownedEnding, carrier);
            if (ending === 'refused') {
                continue;
            }
            if (!ending) {
                return false;
            }
            const progress = clock.readProgress?.();
            if (
                progress?.status !== 'captured' ||
                progress.capturedThroughContextSeconds < ending.contextSeconds + clock.latencySeconds
            ) {
                return false;
            }
            if (clock.nativeOwned) {
                this.endings.set(clock, ending);
                clock.nativeHistory.freezeAutomaticEnding();
            }
        }
        return true;
    }

    constructor(
        private readonly context: CaptureContext,
        private readonly songSecondsAtBeat: (beat: number) => number,
        private readonly onEnding?: () => void,
        private readonly retainUntilEnding = false
    ) {}

    get size() {
        return this.clocks.size;
    }

    readonly isOwnerCurrent = (): boolean => {
        if (captureProjectRootIdentity() === this.rootIdentity) {
            return true;
        }
        this.dispose();
        return false;
    };

    private isActiveObserver(): boolean {
        return this.isOwnerCurrent() && !this.ended;
    }

    private endingFor(clock: CaptureClock, finalizing = false): CaptureEnding {
        const carrier = this.readCarrier();
        const snapshot = this.nativeClock.last;
        if (carrier.carrier === 'browser' || !snapshot) {
            return undefined;
        }
        let timestamp: AudioTimestamp | undefined;
        try {
            timestamp = this.context.getOutputTimestamp?.();
        } catch {
            // A temporarily missing platform clock cannot replace the owner's
            // retained native date with a browser anchor.
        }
        // A cached audible-now reading cannot cap a later Stop across a native
        // date gap. Ask history about the actual gesture if the local clock is
        // also missing, so an unproved tail goes through full PCM recovery.
        let audibleNow = clock.nativeHistory.isProjectionBoundedByObservedDates()
            ? Infinity
            : snapshot.audibleContextSeconds;
        if (timestamp?.contextTime && timestamp.performanceTime) {
            audibleNow = timestamp.contextTime + (performance.now() / 1000 - timestamp.performanceTime / 1000);
        }
        const contextSeconds = Math.min(this.context.currentTime - clock.latencySeconds, audibleNow);
        const terminalEntry = clock.nativeHistory.entryAt(contextSeconds + clock.latencySeconds);
        if (!terminalEntry) {
            clock.nativeHistory.refuseProjection(finalizing ? 'ending' : 'unavailable');
            return undefined;
        }
        return {
            contextSeconds,
            beatAtContextSeconds: (seconds: number) => {
                const entry = clock.nativeHistory.entryAt(Math.min(seconds, contextSeconds) + clock.latencySeconds);
                if (!entry) {
                    // A provisional ending may still close while its full PCM
                    // must be recovered. It cannot authorize final placement.
                    clock.nativeHistory.refuseProjection(finalizing ? 'ending' : 'unavailable');
                    return terminalEntry.beat;
                }
                return entry.beat;
            },
        };
    }

    readonly dispose = (): void => {
        this.ended = true;
        for (const clock of this.clocks.values()) {
            clock.readStart = null;
            clock.readProgress = null;
        }
        this.unregisterClock();
        this.unregisterNative();
        this.unregisterEnding();
    };

    create(trackId: string, latencySeconds = 0): CaptureClock {
        let initial: ReturnType<typeof this.nativeClock.read> = { carrier: 'native', status: 'unavailable' };
        if (this.isOwnerCurrent()) {
            initial = this.nativeClock.read(this.context);
        }
        const nativeHistory = createNativeRecordingCaptureHistory(
            trackId,
            this.nativeClock.admission ?? null,
            latencySeconds,
            () => this.endings.get(clock) ?? this.endingFor(clock)
        );
        let admissionContextSeconds: number | null = null;
        if (
            initial.carrier === 'native' &&
            initial.status === 'available' &&
            initial.snapshot.forwardAuthorized !== false
        ) {
            nativeHistory.observe(initial.snapshot);
            admissionContextSeconds = nativeRecordingEntry(initial.snapshot).contextSeconds;
        }
        const clock: CaptureClock = {
            nativeHistory,
            requestedContextSeconds: this.context.currentTime,
            nativeOwned: initial.carrier === 'native',
            nativePending:
                initial.carrier === 'native' &&
                (initial.status === 'unavailable' || initial.snapshot.forwardAuthorized === false),
            admissionContextSeconds,
            sampleZeroContextSeconds: null,
            admitFirst: (sampleZero, duration) => this.admitFirst(clock, sampleZero, duration),
            bind: (clipId) => this.bind(clock, clipId),
            latencySeconds,
            readStart: null,
            readProgress: null,
            relocation: null,
            discontinuityAtContextSeconds: [],
            pendingRelocations: [],
            frozen: false,
            setReader: (readStart) => {
                if (this.isOwnerCurrent() && !this.ended && this.clocks.get(trackId) === clock) {
                    clock.readProgress = this.retainUntilEnding ? readStart : null;
                    if (!clock.frozen) {
                        clock.readStart = readStart;
                    }
                }
            },
            freeze: (sampleZero, duration) => {
                if (this.isOwnerCurrent()) {
                    freezeCaptureClock(clock, sampleZero, duration);
                }
            },
        };
        this.clocks.set(trackId, clock);
        return clock;
    }

    private admitFirst(clock: CaptureClock, sampleZero: number, duration?: number): void {
        if (!this.isOwnerCurrent()) {
            return;
        }
        const entry = clock.nativeHistory.materialize(sampleZero, duration);
        if (!entry) {
            return;
        }
        clock.relocation = { contextSeconds: entry.contextSeconds, songSeconds: entry.songSeconds };
        const clipId = this.boundClips.get(clock);
        if (clipId) {
            admitRecordingCaptureClock(
                clipId,
                entry.beat,
                entry.contextSeconds,
                () => this.endings.get(clock) ?? this.endingFor(clock)
            );
            clock.nativePending = false;
        }
    }

    private bind(clock: CaptureClock, clipId: string): void {
        if (!this.isOwnerCurrent()) {
            return;
        }
        this.boundClips.set(clock, clipId);
        clock.nativeHistory.bind(clipId, this.context.currentTime);
        const read = this.nativeClock.read(this.context);
        if (read.carrier === 'native') {
            if (read.status === 'available') {
                clock.nativeHistory.observe(read.snapshot);
            }
            const first = clock.readStart?.();
            const raw = clock.sampleZeroContextSeconds ?? (first?.status === 'captured' ? first.contextSeconds : null);
            if (raw !== null) {
                clock.admitFirst(raw);
            }
            let entry: ReturnType<typeof nativeRecordingEntry> | null = null;
            if (read.status === 'available' && !clock.nativePending) {
                entry = nativeRecordingEntry(read.snapshot);
            }
            if (read.status === 'available') {
                clock.admissionContextSeconds = read.snapshot.audibleContextSeconds;
            }
            admitRecordingCaptureClock(
                clipId,
                entry?.beat,
                entry?.contextSeconds,
                () => this.endings.get(clock) ?? this.endingFor(clock)
            );
        }
        const first = clock.readStart?.();
        if (first?.status === 'captured') {
            clock.admitFirst(first.contextSeconds);
        }
    }

    private retainInputObservations(
        clock: CaptureClock,
        nativeOutput: boolean,
        nativeSnapshot?: NativeCaptureSnapshot,
        nativeBoundary?: NativeCaptureBoundary
    ): void {
        if (!nativeOutput) {
            clock.nativeOwned = false;
        }
        if (nativeSnapshot) {
            clock.nativeOwned = true;
            clock.nativeHistory.observe(nativeSnapshot);
        }
        if (nativeBoundary) {
            const first = clock.readStart?.();
            const raw = clock.sampleZeroContextSeconds ?? (first?.status === 'captured' ? first.contextSeconds : null);
            clock.nativeHistory.retain(nativeBoundary, raw);
        }
    }

    private readonly retainClock: CaptureClockObserver = (
        beat,
        contextSeconds,
        relocated,
        effectiveFromContextSeconds,
        songSeconds,
        nativeOutput = false,
        nativeBoundary?: NativeCaptureBoundary,
        nativeSnapshot?: NativeCaptureSnapshot,
        tempoSnapshot?: CaptureTempoSnapshot
    ): void => {
        if (!this.isActiveObserver()) {
            return;
        }
        let relocation: CaptureRelocation | null = null;
        if (relocated) {
            relocation = { contextSeconds, songSeconds: songSeconds ?? this.songSecondsAtBeat(beat) };
            if (effectiveFromContextSeconds !== undefined) {
                relocation.effectiveFromContextSeconds = effectiveFromContextSeconds;
            }
            if (tempoSnapshot !== undefined) {
                relocation.tempoSnapshot = tempoSnapshot;
            }
        }
        for (const clock of this.clocks.values()) {
            this.retainInputObservations(clock, nativeOutput, nativeSnapshot, nativeBoundary);
            const clipId = this.boundClips.get(clock);
            if (nativeOutput && relocated && clipId && !clock.nativePending) {
                admitRecordingCaptureClock(
                    clipId,
                    beat,
                    contextSeconds,
                    () => this.endings.get(clock) ?? this.endingFor(clock)
                );
            }
            if (clock.frozen) {
                continue;
            }
            let ownedRelocation = relocation;
            if (relocation && nativeOutput) {
                ownedRelocation = {
                    ...relocation,
                    effectiveFromContextSeconds:
                        (relocation.effectiveFromContextSeconds ?? relocation.contextSeconds) + clock.latencySeconds,
                };
            }
            retainCaptureRelocation(clock, ownedRelocation);
        }
        // A browser-admitted owner may still hand over to native playback.
        // Its observer remains owned until the synchronous ending detaches it.
    };

    private readCarrier() {
        const read = this.nativeClock.read(this.context);
        // Admission remains present when only the Web Audio timestamp needed
        // to map a valid native date is temporarily missing.
        if (read.carrier === 'native' && read.status === 'unavailable' && !this.nativeClock.admission) {
            for (const clock of this.clocks.values()) {
                clock.nativeHistory.boundProjectionByObservedDates();
            }
        }
        return read;
    }

    private readonly readNative = (): ReturnType<ReturnType<typeof createNativeRecordingCaptureClock>['read']> => {
        if (!this.isOwnerCurrent()) {
            return { carrier: 'native', status: 'unavailable' };
        }
        const read = this.readCarrier();
        if (read.carrier === 'browser') {
            for (const clock of this.clocks.values()) {
                clock.nativeOwned = false;
                clock.nativePending = false;
            }
        }
        if (read.carrier === 'native' && read.status === 'available') {
            for (const clock of this.clocks.values()) {
                clock.nativeOwned = true;
                clock.nativeHistory.observe(read.snapshot);
                const first = clock.readStart?.();
                if (first?.status === 'captured') {
                    clock.admitFirst(first.contextSeconds);
                }
            }
        }
        return read;
    };

    private readonly readSourceStart = (): number | null => {
        if (!this.isOwnerCurrent()) {
            return null;
        }
        const starts = Array.from(this.clocks.values(), (clock) => {
            const first = clock.readStart?.();
            const raw = clock.sampleZeroContextSeconds ?? (first?.status === 'captured' ? first.contextSeconds : null);
            if (raw === null) {
                return Math.min(
                    clock.requestedContextSeconds - clock.latencySeconds,
                    clock.admissionContextSeconds ?? Infinity
                );
            }
            return Math.min(raw - clock.latencySeconds, clock.admissionContextSeconds ?? Infinity);
        });
        if (starts.length > 0) {
            return Math.min(...starts);
        }
        return null;
    };

    private readonly finish = (): void => {
        if (!this.isOwnerCurrent()) {
            return;
        }
        observeSoundedTerminalSeam(this.context, this.retainClock);
        for (const clock of this.clocks.values()) {
            if (!this.endings.has(clock)) {
                this.endings.set(clock, this.endingFor(clock, true));
            }
        }
        const terminal = this.nativeClock.read(this.context);
        if (
            this.nativeClock.last &&
            terminal.carrier === 'native' &&
            (terminal.status === 'unavailable' || terminal.snapshot.quality === 'degraded')
        ) {
            notifyUser(
                'Recording timing could not be verified. Your audio was kept; check its alignment before playback.',
                'warning'
            );
        }
        this.onEnding?.();
        this.dispose();
    };

    remove(trackId: string): void {
        const clock = this.clocks.get(trackId);
        if (clock) {
            clock.readStart = null;
            clock.readProgress = null;
        }
        this.clocks.delete(trackId);
        if (this.clocks.size === 0 && !this.retainUntilEnding) {
            this.dispose();
        }
    }

    register(): void {
        if (!this.isOwnerCurrent() || this.ended) {
            return;
        }
        this.unregisterClock = recordingLifecycle.registerCaptureClock(this.retainClock);
        this.unregisterNative = recordingLifecycle.registerNativeCaptureClock(this.readNative, this.readSourceStart);
        this.unregisterEnding = recordingLifecycle.registerEnding(this.finish);
    }
}

/** Retain only the sounded occurrences that can contain each producer's first frame. */
export function createRecordingCaptureClocks(
    context: CaptureContext,
    songSecondsAtBeat: (beat: number) => number,
    onEnding?: () => void,
    retainUntilEnding = false
) {
    return new RecordingCaptureClocks(context, songSecondsAtBeat, onEnding, retainUntilEnding);
}
