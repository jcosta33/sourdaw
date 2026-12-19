/**
 * Arpeggiator — Yeast's flagship MIDI processor.
 *
 * Takes held notes and outputs a timed pattern derived from that held set.
 * Supports modes (up/down/up-down/random/order/chord/pattern), gate, swing,
 * octave expansion, velocity modes, latch, and multiple trigger modes.
 */

import {
    type ArpStep,
    ARP_PATTERN_PARAM_PREFIX,
    createDefaultPattern,
    decodeArpPatternParams,
    DEFAULT_ARP_PATTERN_LENGTH,
    extractArpPatternParams,
} from '../../models/ArpPattern';
import {
    type MidiEvent,
    type TransportInfo,
    type RateValue,
    rateToBeats,
    samplesPerBeat,
} from '../../models/MidiEvent';
import { YEAST_PREVIEW_CAPACITY } from '../../models/YeastPreviewSnapshot';
import { BaseMidiProcessor } from '../BaseMidiProcessor';
import { LCG_MAX, nextLcg } from '../lcgRandom';
import {
    type ActiveNote,
    type MidiProcessorParams,
    EMIT_FALLBACK_BLOCK_SPAN_SAMPLES,
    resolveBlockEndSamples,
    ScheduledEventQueue,
} from '../MidiProcessor';

import type { YeastPreviewDecisionSink } from '../YeastPreviewSidecar';

// ── Types ────────────────────────────────────────────────────────────────────

type HeldNote = {
    channel: number;
    note: number;
    velocity: number;
    pressedOrder: number;
    trackId?: string;
    noteInstanceId?: string;
};

type GeneratedNoteOn = MidiEvent & { durationSamples: number; kind: Extract<MidiEvent['kind'], { type: 'noteOn' }> };

type ArpMode = 'up' | 'down' | 'upDown' | 'downUp' | 'random' | 'order' | 'chord' | 'pattern';

type VelocityMode = 'input' | 'fixed' | 'random';

type RestartMode = 'freeRunning' | 'restartOnNote' | 'restartOnBar';

type OctaveDirection = 'up' | 'down' | 'upDown';

// ── Arpeggiator ──────────────────────────────────────────────────────────────

export class Arpeggiator extends BaseMidiProcessor {
    readonly name = 'Arpeggiator';
    readonly providesPreviewDecisions = true;

    // Parameters
    private mode: ArpMode = 'up';
    private rate: RateValue = { type: 'straight', denom: 8 };
    private gate = 0.8; // 0.01 – 2.0
    private swing = 0.0; // 0.0 – 1.0
    private octaveRange = 1; // 1 – 4
    private octaveDirection: OctaveDirection = 'up';
    private velocityMode: VelocityMode = 'input';
    private fixedVelocity = 100;
    private latchEnabled = false;
    private restartMode: RestartMode = 'restartOnNote';
    private pattern: ArpStep[] = createDefaultPattern(DEFAULT_ARP_PATTERN_LENGTH);
    /** Last pattern subset handed to `replaceParams`, so an unchanged one skips the decode. */
    private appliedPatternParams: Record<string, number> = {};
    private appliedPatternParamCount = 0;
    // State
    private held: HeldNote[] = [];
    private latched: HeldNote[] = [];
    private pressCounter = 0;
    private stepIndex = 0;
    private lastStepTimeSamples = -Infinity;
    private activeGenerated: ActiveNote[] = [];
    private scheduled = new ScheduledEventQueue();
    // Reused across blocks so the per-block scheduled drain allocates nothing.
    private readonly drainScratch: MidiEvent[] = [];
    private readonly inputScratch: MidiEvent[] = [];
    private pendingRatchets: Array<{ event: GeneratedNoteOn; probability: number | null }> = [];
    private readonly futureInput = new ScheduledEventQueue();
    private periodicStepsRemaining = 64;
    private rngState = 0xdead;
    private readonly rejectedPitch = new Uint8Array(YEAST_PREVIEW_CAPACITY);
    private readonly rejectedVelocity = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly rejectedChannel = new Uint8Array(YEAST_PREVIEW_CAPACITY);
    private readonly rejectedTrackId: Array<string | undefined> = Array.from(
        { length: YEAST_PREVIEW_CAPACITY },
        () => undefined
    );
    private rejectedCandidateCount = 0;

    constructor(id?: string) {
        super(id ?? `arp-${Date.now()}`);
    }

    // ── MidiProcessor interface ──────────────────────────────────────────

    processMidi(
        input: readonly MidiEvent[],
        output: MidiEvent[],
        transport: TransportInfo,
        preview?: YeastPreviewDecisionSink
    ): void {
        const blockStart = transport.blockStartSamples ?? transport.ppqPosition * samplesPerBeat(transport);
        const blockEnd = resolveBlockEndSamples(transport, blockStart, EMIT_FALLBACK_BLOCK_SPAN_SAMPLES);
        const stepLenSamples = rateToBeats(this.rate) * samplesPerBeat(transport);
        this.periodicStepsRemaining = 64;
        const hasDeferredInput = this.prepareInput(input, blockEnd);
        const events = this.inputScratch;
        if (this.restartMode !== 'restartOnNote') {
            this.pendingRatchets.length = 0;
            if (hasDeferredInput) {
                events.sort((a, b) => a.timeSamples - b.timeSamples);
            }
            for (const event of events) {
                this.applyInputEvent(event, output);
            }
            if (this.getEffectivePool().length === 0) {
                this.drainScheduledNoteOffs(output, blockEnd);
                events.length = 0;
                return;
            }
            if (!transport.isPlaying) {
                events.length = 0;
                return;
            }
            if (this.lastStepTimeSamples === -Infinity) {
                this.lastStepTimeSamples = events[0]?.timeSamples ?? blockStart;
            }
            this.renderSteps(output, blockEnd, { stepLenSamples }, preview);
            this.drainScheduledNoteOffs(output, blockEnd);
            events.length = 0;
            return;
        }
        this.processOnNote(output, transport, { blockStart, blockEnd, stepLenSamples }, preview);
    }

    private prepareInput(input: readonly MidiEvent[], blockEnd: number): boolean {
        const events = this.inputScratch;
        events.length = 0;
        this.futureInput.drainRangeInto(-Infinity, blockEnd, events);
        const hasDeferredInput = events.length > 0;
        for (const event of input) {
            if (
                this.restartMode === 'restartOnNote' &&
                event.timeSamples >= blockEnd &&
                (event.kind.type === 'noteOn' || event.kind.type === 'noteOff')
            ) {
                // A future note must not affect an earlier attack in the next block.
                this.futureInput.push(event);
            } else {
                events.push(event);
            }
        }
        return hasDeferredInput;
    }

    private processOnNote(
        output: MidiEvent[],
        transport: TransportInfo,
        timing: { blockStart: number; blockEnd: number; stepLenSamples: number },
        preview?: YeastPreviewDecisionSink
    ): void {
        const { blockEnd, stepLenSamples } = timing;
        const events = this.inputScratch;
        events.sort((a, b) => a.timeSamples - b.timeSamples);

        let index = 0;
        while (index < events.length) {
            const firstEvent = events[index];
            if (!firstEvent) {
                break;
            }
            const time = firstEvent.timeSamples;
            if (transport.isPlaying) {
                this.renderSteps(output, Math.min(time, blockEnd), { stepLenSamples }, preview);
                this.emitPendingRatchets(output, Math.min(time, blockEnd), preview);
            }
            let restart = firstEvent.kind.type === 'noteOn';
            this.applyInputEvent(firstEvent, output);
            index++;
            let nextEvent = events[index];
            while (nextEvent && nextEvent.timeSamples === time) {
                restart ||= nextEvent.kind.type === 'noteOn';
                this.applyInputEvent(nextEvent, output);
                index++;
                nextEvent = events[index];
            }
            if (restart || this.getEffectivePool().length === 0) {
                this.pendingRatchets.length = 0;
            }
            if (restart) {
                this.stepIndex = 0;
                this.lastStepTimeSamples = time;
            }
            // Apply every event at this frame before selecting the chord for step zero.
            if (transport.isPlaying && restart) {
                this.renderSteps(output, time, { stepLenSamples, firstStepTime: time }, preview);
            }
        }
        this.finishOnNoteWindow(output, transport, timing, preview);
    }

    private finishOnNoteWindow(
        output: MidiEvent[],
        transport: TransportInfo,
        timing: { blockStart: number; blockEnd: number; stepLenSamples: number },
        preview?: YeastPreviewDecisionSink
    ): void {
        const { blockStart, blockEnd, stepLenSamples } = timing;
        this.inputScratch.length = 0;
        if (transport.isPlaying && this.getEffectivePool().length > 0) {
            if (this.lastStepTimeSamples === -Infinity) {
                this.lastStepTimeSamples = blockStart;
            }
            this.renderSteps(output, blockEnd, { stepLenSamples }, preview);
        }
        if (transport.isPlaying) {
            this.emitPendingRatchets(output, blockEnd, preview);
        }
        // Drain removes matching active entries so a later step cannot emit the same off twice.
        if (transport.isPlaying || this.getEffectivePool().length === 0) {
            this.drainScheduledNoteOffs(output, blockEnd);
        }
    }

    private applyInputEvent(event: MidiEvent, output: MidiEvent[]): void {
        if (event.kind.type === 'noteOn') {
            this.addHeldNote(
                event.kind.channel,
                event.kind.note,
                event.kind.velocity,
                event.trackId,
                event.noteInstanceId
            );
        } else if (event.kind.type === 'noteOff') {
            this.removeHeldNote(event.kind.channel, event.kind.note, event.trackId, event.noteInstanceId);
        } else {
            output.push(event);
        }
    }

    private renderSteps(
        output: MidiEvent[],
        end: number,
        timing: { stepLenSamples: number; firstStepTime?: number },
        preview?: YeastPreviewDecisionSink
    ): void {
        const { stepLenSamples } = timing;
        let { firstStepTime } = timing;
        const pool = this.getEffectivePool();
        if (pool.length === 0) {
            return;
        }
        while (true) {
            const stepTime = firstStepTime ?? this.lastStepTimeSamples + stepLenSamples;
            const swingOffset = this.stepIndex % 2 === 1 ? this.swing * stepLenSamples * 0.5 : 0;
            const actualTime = stepTime + swingOffset;
            if (firstStepTime === undefined) {
                const boundaryTime = this.restartMode === 'restartOnNote' ? actualTime : stepTime;
                if (this.periodicStepsRemaining === 0 || !(boundaryTime < end)) {
                    break;
                }
                this.periodicStepsRemaining--;
            }
            firstStepTime = undefined;

            if (this.restartMode === 'restartOnNote') {
                this.emitPendingRatchets(output, actualTime, preview);
            }

            // Kill previous step's notes that should end
            this.expireNotes(output, actualTime);

            // Get pattern step (if in pattern mode)
            const patternStep = this.mode === 'pattern' ? this.pattern[this.stepIndex % this.pattern.length] : null;

            // Skip inactive or rested steps
            if (patternStep && (!patternStep.active || patternStep.stepType === 'rest')) {
                this.advanceStep(pool.length);
                this.lastStepTimeSamples = stepTime;
                continue;
            }

            // Tied lifetime was reserved on the preceding Note On.
            if (patternStep && patternStep.stepType === 'tie') {
                this.advanceStep(pool.length);
                this.lastStepTimeSamples = stepTime;
                continue;
            }

            // Keep the probability rejection ahead of candidate materialization.
            // Disabled capture takes the original allocation-free fast path;
            // enabled capture writes rejected candidates through fixed scratch.
            if (patternStep && patternStep.probability < 1.0) {
                this.rngState = nextLcg(this.rngState);
                if (this.rngState / LCG_MAX > patternStep.probability) {
                    const expandedCount = this.countExpandedNotes(pool);
                    if (preview) {
                        this.recordRejectedStep(preview, pool, patternStep, actualTime, stepLenSamples);
                    }
                    this.advanceStep(expandedCount);
                    this.lastStepTimeSamples = stepTime;
                    continue;
                }
            }

            // Get the note(s) for this step. A pattern step picks with its own
            // selector; only outside pattern mode does the arp-wide mode decide.
            const expandedPool = this.expandOctaves(pool);
            let stepNotes: HeldNote[];
            if (patternStep?.stepType === 'chord') {
                stepNotes = expandedPool;
            } else if (patternStep) {
                stepNotes = this.selectPatternStepNotes(expandedPool, patternStep);
            } else {
                stepNotes = this.selectStepNotes(expandedPool);
            }

            // Apply per-step octave and semitone offsets
            if (patternStep && (patternStep.octaveOffset !== 0 || patternStep.semitoneOffset !== 0)) {
                const offset = patternStep.octaveOffset * 12 + patternStep.semitoneOffset;
                stepNotes = stepNotes.map((sn) => ({
                    ...sn,
                    note: Math.max(0, Math.min(127, sn.note + offset)),
                }));
            }

            // Emit notes (with ratchet subdivisions)
            const ratchetCount = patternStep?.ratchet ?? 1;
            const ratchetInterval = stepLenSamples / ratchetCount;
            const baseGate = patternStep ? this.gate * patternStep.gateMul : this.gate;
            const noteDuration = ratchetInterval * baseGate;
            const finalNoteDuration = noteDuration + this.countFollowingTieSteps() * stepLenSamples;

            for (let ratchetIdx = 0; ratchetIdx < ratchetCount; ratchetIdx++) {
                const ratchetTime = actualTime + ratchetIdx * ratchetInterval;

                for (const sn of stepNotes) {
                    const vel = patternStep?.velocityOverride
                        ? patternStep.velocity
                        : this.computeVelocity(sn.velocity);

                    const noteInstanceId = this.createGeneratedNoteInstanceId();
                    const noteOn: GeneratedNoteOn = {
                        timeSamples: ratchetTime,
                        durationSamples: finalNoteDuration,
                        trackId: sn.trackId,
                        noteInstanceId,
                        kind: { type: 'noteOn', channel: sn.channel, note: sn.note, velocity: vel },
                    };
                    const probability = patternStep?.probability ?? null;
                    if (this.restartMode === 'restartOnNote' && ratchetIdx > 0) {
                        this.pendingRatchets.push({ event: noteOn, probability });
                    } else {
                        this.emitGeneratedNote(noteOn, probability, output, preview);
                    }
                }
            }

            // Advance step
            this.advanceStep(expandedPool.length);
            this.lastStepTimeSamples = stepTime;
        }
    }

    private emitPendingRatchets(output: MidiEvent[], end: number, preview?: YeastPreviewDecisionSink): void {
        this.pendingRatchets.sort((a, b) => a.event.timeSamples - b.event.timeSamples);
        let write = 0;
        for (const pending of this.pendingRatchets) {
            if (pending.event.timeSamples < end) {
                this.expireNotes(output, pending.event.timeSamples);
                this.emitGeneratedNote(pending.event, pending.probability, output, preview);
            } else {
                this.pendingRatchets[write++] = pending;
            }
        }
        this.pendingRatchets.length = write;
    }

    private emitGeneratedNote(
        noteOn: GeneratedNoteOn,
        probability: number | null,
        output: MidiEvent[],
        preview?: YeastPreviewDecisionSink
    ): void {
        const { channel, note, velocity } = noteOn.kind;
        const duration = noteOn.durationSamples;
        output.push(noteOn);
        preview?.recordDecision(
            noteOn.timeSamples,
            duration,
            note,
            velocity,
            probability,
            true,
            this.id,
            noteOn.trackId,
            noteOn
        );
        const offTime = noteOn.timeSamples + duration;
        this.scheduled.push({
            timeSamples: offTime,
            trackId: noteOn.trackId,
            noteInstanceId: noteOn.noteInstanceId,
            kind: { type: 'noteOff', channel, note },
        });
        this.activeGenerated.push({
            channel,
            note,
            noteInstanceId: noteOn.noteInstanceId,
            offTimeSamples: offTime,
            trackId: noteOn.trackId,
        });
    }

    reset(): void {
        this.held = [];
        this.latched = [];
        this.stepIndex = 0;
        this.lastStepTimeSamples = -Infinity;
        this.activeGenerated = [];
        this.scheduled.clear();
        this.futureInput.clear();
        this.pendingRatchets.length = 0;
    }

    /** Set the custom arp pattern (for pattern mode). */
    setPattern(steps: ArpStep[]): void {
        this.pattern = steps;
    }

    /** Get current pattern for UI. */
    getPattern(): ArpStep[] {
        return [...this.pattern];
    }
    getCurrentStep(): number {
        return this.stepIndex;
    }

    protected resetParams(): void {
        this.mode = 'up';
        this.rate = { type: 'straight', denom: 8 };
        this.gate = 0.8;
        this.swing = 0;
        this.octaveRange = 1;
        this.octaveDirection = 'up';
        this.velocityMode = 'input';
        this.fixedVelocity = 100;
        this.latchEnabled = false;
        this.restartMode = 'restartOnNote';
        this.pattern = createDefaultPattern(DEFAULT_ARP_PATTERN_LENGTH);
    }

    /**
     * The pattern is carried by the `pattern_`-prefixed params rather than by a
     * single `setParam` name: one step spans eleven fields, so the value is a
     * whole record, not a scalar. Decoding once here — after the base class has
     * reset the params and applied every scalar — keeps a single decode path
     * and leaves `setParam` a pure scalar switch.
     *
     * The decode is skipped when the pattern subset is byte-identical to the
     * one already applied. `MidiRack.replaceProjection` calls `replaceParams`
     * on EVERY processor on every projection write, and a knob drag projects
     * per tick, so an unconditional decode would rebuild the whole step array
     * on every tick of an edit that never touched the pattern. The comparison
     * is exact rather than a hash — a hash collision would silently strand the
     * live pattern on a stale value — and allocates nothing when unchanged.
     * The initial empty subset matches a projection with no pattern params,
     * whose decode result is exactly the default pattern already installed.
     */
    replaceParams(params: MidiProcessorParams): void {
        const patternUnchanged = this.patternParamsAlreadyApplied(params);
        // `super.replaceParams` runs `resetParams`, which reinstalls the default
        // pattern; hold the live array so an unchanged pattern keeps its identity.
        const retainedPattern = this.pattern;
        super.replaceParams(params);
        if (patternUnchanged) {
            this.pattern = retainedPattern;
            return;
        }
        this.appliedPatternParams = extractArpPatternParams(params);
        this.appliedPatternParamCount = Object.keys(this.appliedPatternParams).length;
        this.setPattern(decodeArpPatternParams(params));
    }

    /** Exact comparison against the last-applied pattern subset, without allocating. */
    private patternParamsAlreadyApplied(params: MidiProcessorParams): boolean {
        let count = 0;
        for (const name in params) {
            if (!name.startsWith(ARP_PATTERN_PARAM_PREFIX)) {
                continue;
            }
            count++;
            if (this.appliedPatternParams[name] !== params[name]) {
                return false;
            }
        }
        return count === this.appliedPatternParamCount;
    }

    setParam(name: string, value: number): void {
        switch (name) {
            case 'mode':
                this.mode =
                    (['up', 'down', 'upDown', 'downUp', 'random', 'order', 'chord', 'pattern'] as const)[value] ?? 'up';
                break;
            case 'rate_denom':
                this.rate = { ...this.rate, denom: Math.max(1, value) };
                break;
            case 'rate_type':
                this.rate = { ...this.rate, type: (['straight', 'dotted', 'triplet'] as const)[value] ?? 'straight' };
                break;
            case 'gate':
                this.gate = Math.max(0.01, Math.min(2.0, value));
                break;
            case 'swing':
                this.swing = Math.max(0, Math.min(1, value));
                break;
            case 'octave_range':
                this.octaveRange = Math.max(1, Math.min(4, Math.round(value)));
                break;
            case 'octave_direction':
                this.octaveDirection = (['up', 'down', 'upDown'] as const)[value] ?? 'up';
                break;
            case 'velocity_mode':
                this.velocityMode = (['input', 'fixed', 'random'] as const)[value] ?? 'input';
                break;
            case 'fixed_velocity':
                this.fixedVelocity = Math.max(1, Math.min(127, Math.round(value)));
                break;
            case 'latch':
                this.latchEnabled = value > 0.5;
                break;
            case 'restart_mode':
                this.restartMode =
                    (['freeRunning', 'restartOnNote', 'restartOnBar'] as const)[value] ?? 'restartOnNote';
                break;
        }
    }

    // ── Internal ─────────────────────────────────────────────────────────

    private addHeldNote(
        channel: number,
        note: number,
        velocity: number,
        trackId?: string,
        noteInstanceId?: string
    ): void {
        if (
            noteInstanceId !== undefined &&
            this.held.some((heldNote) => heldNote.trackId === trackId && heldNote.noteInstanceId === noteInstanceId)
        ) {
            return;
        }

        this.pressCounter++;
        const hn: HeldNote = { channel, note, velocity, pressedOrder: this.pressCounter, trackId, noteInstanceId };
        this.held.push(hn);

        if (this.latchEnabled) {
            // Audio-thread note: shallow copy of small held-notes array (typically <12 items).
            // Low-impact allocation — pre-allocated ring buffer not warranted for this size.
            this.latched = [...this.held];
        }
    }

    private removeHeldNote(channel: number, note: number, trackId?: string, noteInstanceId?: string): void {
        // Audio-thread: in-place removal avoids allocating a new array
        const idx = this.held.findIndex((heldNote) => {
            if (noteInstanceId !== undefined) {
                return heldNote.trackId === trackId && heldNote.noteInstanceId === noteInstanceId;
            }
            return (
                heldNote.trackId === trackId &&
                heldNote.channel === channel &&
                heldNote.note === note &&
                heldNote.noteInstanceId === undefined
            );
        });
        if (idx !== -1) {
            this.held.splice(idx, 1);
        }
    }

    private getEffectivePool(): HeldNote[] {
        if (this.latchEnabled) {
            return this.held.length > 0 ? this.held : this.latched;
        }
        return this.held;
    }

    private expandOctaves(pool: HeldNote[]): HeldNote[] {
        if (this.octaveRange <= 1) {
            return pool;
        }

        const expanded: HeldNote[] = [];
        const octaves: number[] = [];

        if (this.octaveDirection === 'up') {
            for (let output = 0; output < this.octaveRange; output++) {
                octaves.push(output);
            }
        } else if (this.octaveDirection === 'down') {
            for (let output = 0; output > -this.octaveRange; output--) {
                octaves.push(output);
            }
        } else {
            for (let output = 0; output < this.octaveRange; output++) {
                octaves.push(output);
            }
            for (let output = this.octaveRange - 2; output > 0; output--) {
                octaves.push(output);
            }
        }

        for (const oct of octaves) {
            for (const hn of pool) {
                const note = hn.note + oct * 12;
                if (note >= 0 && note <= 127) {
                    expanded.push({ ...hn, note });
                }
            }
        }

        return expanded;
    }

    private selectStepNotes(pool: HeldNote[]): HeldNote[] {
        if (pool.length === 0) {
            return [];
        }

        // Sort pool by pitch for Up/Down modes, by press order for Order mode
        const byPitch = [...pool].sort((alpha, b) => alpha.note - b.note);
        const byOrder = [...pool].sort((alpha, b) => alpha.pressedOrder - b.pressedOrder);

        switch (this.mode) {
            case 'up':
                return [byPitch[this.stepIndex % byPitch.length]!];
            case 'down':
                return [byPitch[byPitch.length - 1 - (this.stepIndex % byPitch.length)]!];
            case 'upDown': {
                const idx = this.reflectedIndex(this.stepIndex, byPitch.length);
                return [byPitch[idx]!];
            }
            case 'downUp': {
                const idx = byPitch.length - 1 - this.reflectedIndex(this.stepIndex, byPitch.length);
                return [byPitch[Math.max(0, idx)]!];
            }
            case 'random': {
                this.rngState = nextLcg(this.rngState);
                const idx = this.rngState % byPitch.length;
                return [byPitch[idx]!];
            }
            case 'order':
                return [byOrder[this.stepIndex % byOrder.length]!];
            case 'chord':
                return byPitch;
            case 'pattern': {
                // Reached only when a pattern step is absent (empty pattern).
                // A present step picks through `selectPatternStepNotes`.
                return [byPitch[this.stepIndex % byPitch.length]!];
            }
        }
        return [];
    }

    /**
     * Pick this pattern step's note(s) from the expanded pool.
     *
     * Two independent controls land here. `noteSelector` chooses WHICH note the
     * step takes — the per-step counterpart to the arp-wide mode, and the reason
     * a pattern can walk the chord in an order no single mode produces. Step type
     * `random` re-rolls the pick every pass, so a step can stay unpredictable
     * while its neighbours stay fixed; it draws from the same pinned `rngState`
     * as probability and mode `random`, so a given seed still replays identically.
     */
    private selectPatternStepNotes(pool: HeldNote[], step: ArpStep): HeldNote[] {
        if (pool.length === 0) {
            return [];
        }
        const byPitch = [...pool].sort((alpha, b) => alpha.note - b.note);

        if (step.stepType === 'random') {
            this.rngState = nextLcg(this.rngState);
            return [byPitch[this.rngState % byPitch.length]!];
        }

        const selector = step.noteSelector;
        switch (selector.type) {
            case 'previous': {
                // One behind the walking position, wrapped.
                const index = (((this.stepIndex - 1) % byPitch.length) + byPitch.length) % byPitch.length;
                return [byPitch[index]!];
            }
            case 'index':
                return [byPitch[Math.min(selector.index, byPitch.length - 1)]!];
            case 'random': {
                this.rngState = nextLcg(this.rngState);
                return [byPitch[this.rngState % byPitch.length]!];
            }
            case 'lowest':
                return [byPitch[0]!];
            case 'highest':
                return [byPitch[byPitch.length - 1]!];
            case 'next':
                return [byPitch[this.stepIndex % byPitch.length]!];
        }
        return [];
    }

    private reflectedIndex(step: number, len: number): number {
        if (len <= 1) {
            return 0;
        }
        const cycle = (len - 1) * 2;
        const pos = step % cycle;
        return pos < len ? pos : cycle - pos;
    }

    private advanceStep(poolSize: number): void {
        if (poolSize === 0) {
            return;
        }
        this.stepIndex++;
    }

    private countFollowingTieSteps(): number {
        if (this.mode !== 'pattern' || this.pattern.length < 2) {
            return 0;
        }
        let count = 0;
        for (let offset = 1; offset < this.pattern.length; offset++) {
            const step = this.pattern[(this.stepIndex + offset) % this.pattern.length];
            if (!step?.active || step.stepType !== 'tie') {
                break;
            }
            count++;
        }
        return count;
    }

    private computeVelocity(inputVel: number): number {
        switch (this.velocityMode) {
            case 'input':
                return inputVel;
            case 'fixed':
                return this.fixedVelocity;
            case 'random': {
                this.rngState = nextLcg(this.rngState);
                return 40 + (this.rngState % 88); // 40-127
            }
        }
        return inputVel;
    }

    private previewVelocity(inputVelocity: number, step: ArpStep): number {
        if (step.velocityOverride) {
            return step.velocity;
        }
        if (this.velocityMode === 'fixed') {
            return this.fixedVelocity;
        }
        return inputVelocity;
    }

    private countExpandedNotes(pool: readonly HeldNote[]): number {
        let count = 0;
        if (this.octaveDirection === 'down') {
            for (let octave = 0; octave > -this.octaveRange; octave--) {
                count += this.countExpandedNotesAtOctave(pool, octave);
            }
            return count;
        }
        for (let octave = 0; octave < this.octaveRange; octave++) {
            count += this.countExpandedNotesAtOctave(pool, octave);
        }
        if (this.octaveDirection === 'upDown') {
            for (let octave = this.octaveRange - 2; octave > 0; octave--) {
                count += this.countExpandedNotesAtOctave(pool, octave);
            }
        }
        return count;
    }

    private countExpandedNotesAtOctave(pool: readonly HeldNote[], octave: number): number {
        let count = 0;
        for (let index = 0; index < pool.length; index++) {
            const pitch = pool[index]!.note + octave * 12;
            if (pitch >= 0 && pitch <= 127) {
                count += 1;
            }
        }
        return count;
    }

    private recordRejectedStep(
        preview: YeastPreviewDecisionSink,
        pool: readonly HeldNote[],
        step: ArpStep,
        actualTime: number,
        stepLenSamples: number
    ): void {
        this.fillRejectedCandidates(pool);
        this.sortRejectedCandidates();
        const ratchetCount = step.ratchet;
        const ratchetInterval = stepLenSamples / ratchetCount;
        const noteDuration =
            ratchetInterval * this.gate * step.gateMul + this.countFollowingTieSteps() * stepLenSamples;
        const candidateStart = step.stepType === 'chord' ? 0 : this.stepIndex % this.rejectedCandidateCount;
        const candidateEnd = step.stepType === 'chord' ? this.rejectedCandidateCount : candidateStart + 1;
        const pitchOffset = step.octaveOffset * 12 + step.semitoneOffset;

        for (let ratchetIndex = 0; ratchetIndex < ratchetCount; ratchetIndex++) {
            const ratchetTime = actualTime + ratchetIndex * ratchetInterval;
            for (let index = candidateStart; index < candidateEnd; index++) {
                preview.recordDecision(
                    ratchetTime,
                    noteDuration,
                    Math.max(0, Math.min(127, this.rejectedPitch[index]! + pitchOffset)),
                    this.previewVelocity(this.rejectedVelocity[index]!, step),
                    step.probability,
                    false,
                    this.id,
                    this.rejectedTrackId[index]
                );
            }
        }
    }

    private fillRejectedCandidates(pool: readonly HeldNote[]): void {
        this.rejectedCandidateCount = 0;
        if (this.octaveDirection === 'down') {
            for (let octave = 0; octave > -this.octaveRange; octave--) {
                this.appendRejectedOctave(pool, octave);
            }
            return;
        }
        for (let octave = 0; octave < this.octaveRange; octave++) {
            this.appendRejectedOctave(pool, octave);
        }
        if (this.octaveDirection === 'upDown') {
            for (let octave = this.octaveRange - 2; octave > 0; octave--) {
                this.appendRejectedOctave(pool, octave);
            }
        }
    }

    private appendRejectedOctave(pool: readonly HeldNote[], octave: number): void {
        for (let index = 0; index < pool.length; index++) {
            if (this.rejectedCandidateCount === YEAST_PREVIEW_CAPACITY) {
                return;
            }
            const held = pool[index]!;
            const pitch = held.note + octave * 12;
            if (pitch < 0 || pitch > 127) {
                continue;
            }
            const slot = this.rejectedCandidateCount++;
            this.rejectedPitch[slot] = pitch;
            this.rejectedVelocity[slot] = held.velocity;
            this.rejectedChannel[slot] = held.channel;
            this.rejectedTrackId[slot] = held.trackId;
        }
    }

    private sortRejectedCandidates(): void {
        for (let index = 1; index < this.rejectedCandidateCount; index++) {
            let cursor = index;
            while (cursor > 0 && this.rejectedPitch[cursor - 1]! > this.rejectedPitch[cursor]!) {
                const previousPitch = this.rejectedPitch[cursor - 1]!;
                const previousVelocity = this.rejectedVelocity[cursor - 1]!;
                const previousChannel = this.rejectedChannel[cursor - 1]!;
                const previousTrackId = this.rejectedTrackId[cursor - 1];
                this.rejectedPitch[cursor - 1] = this.rejectedPitch[cursor]!;
                this.rejectedVelocity[cursor - 1] = this.rejectedVelocity[cursor]!;
                this.rejectedChannel[cursor - 1] = this.rejectedChannel[cursor]!;
                this.rejectedTrackId[cursor - 1] = this.rejectedTrackId[cursor];
                this.rejectedPitch[cursor] = previousPitch;
                this.rejectedVelocity[cursor] = previousVelocity;
                this.rejectedChannel[cursor] = previousChannel;
                this.rejectedTrackId[cursor] = previousTrackId;
                cursor -= 1;
            }
        }
    }

    private expireNotes(output: MidiEvent[], now: number): void {
        // Audio-thread: in-place removal avoids two .filter() allocations
        let writeIdx = 0;
        for (let index = 0; index < this.activeGenerated.length; index++) {
            const node = this.activeGenerated[index]!;
            if (node.offTimeSamples <= now) {
                output.push({
                    timeSamples: node.offTimeSamples,
                    trackId: node.trackId,
                    noteInstanceId: node.noteInstanceId,
                    kind: { type: 'noteOff', channel: node.channel, note: node.note },
                });
                // Keep the scheduled queue in sync: the off is emitted here,
                // so the queue must not re-emit it at the block-end drain.
                this.scheduled.removeNoteOff(
                    node.trackId,
                    node.channel,
                    node.note,
                    node.offTimeSamples,
                    node.noteInstanceId
                );
            } else {
                this.activeGenerated[writeIdx] = node;
                writeIdx++;
            }
        }
        this.activeGenerated.length = writeIdx;
    }

    private drainScheduledNoteOffs(output: MidiEvent[], blockEnd: number): void {
        const drained = this.drainScratch;
        drained.length = 0;
        this.scheduled.drainRangeInto(0, blockEnd, drained, this.trackId);
        for (const event of drained) {
            output.push(event);
            if (event.kind.type === 'noteOff') {
                this.removeActiveGenerated(
                    event.trackId,
                    event.kind.channel,
                    event.kind.note,
                    event.timeSamples,
                    event.noteInstanceId
                );
            }
        }
        drained.length = 0;
    }

    private removeActiveGenerated(
        trackId: string | undefined,
        channel: number,
        note: number,
        offTimeSamples: number,
        noteInstanceId?: string
    ): void {
        const idx = this.activeGenerated.findIndex(
            (an) =>
                an.trackId === trackId &&
                an.channel === channel &&
                an.note === note &&
                an.offTimeSamples === offTimeSamples &&
                (noteInstanceId === undefined || an.noteInstanceId === noteInstanceId)
        );
        if (idx !== -1) {
            this.activeGenerated.splice(idx, 1);
        }
    }
}
