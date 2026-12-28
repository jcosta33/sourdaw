/**
 * AudioWorkletProcessor for the Levain suite engine: the processor state
 * machine and coordinator.
 *
 * Uses the generated wasm-bindgen JS bindings (daw_dsp.js) via initSync so all
 * WASM memory management is handled by the generated glue — no manual malloc/free.
 *
 * The wire protocol lives in levainProcessorMessages.ts, the scheduled event
 * queue in levainEventQueue.ts, chunk copy+commit in levainUploadWindow.ts and
 * inbound dispatch in levainMessageDispatch.ts. This coordinator owns the bank
 * ownership/lifecycle state machine, its disposal drain, and the fault/dispose
 * lifecycle. ADR 0052's Message contract tables every answer by state.
 */

import {
    advanceWorkletFrameClock,
    createWorkletFrameClock,
    nextWorkletFrame,
    WORKLET_RENDER_QUANTUM_FRAMES,
} from '#/infra/audioWorklet/workletFrameClock';

import { resolveProcessorWasmModule } from '../transformers/resolveProcessorWasmModule';
import { initSync, LevainInstance } from '../wasm/daw_dsp.js';

import { LevainEventQueue } from './levainEventQueue';
import { dispatchLevainMessage } from './levainMessageDispatch';
import { hasLevainOutput, LevainRenderOutput, type LevainOutput } from './levainRenderOutput';
import { LevainUploadWindow } from './levainUploadWindow';

import type { LevainInboundMessage, LevainMsg, LevainQueued } from './levainProcessorMessages';

type BankRole = 'owner' | 'follower' | 'ready';
type InFlightBank = { owner: LevainProcessor; followers: Set<LevainProcessor> };
type WasmModuleSlot = { module: WebAssembly.Module | null };

const inFlightBanks = new Map<string, InFlightBank>();

/**
 * PCM entries one `releaseRetiredBank` message frees. Freeing 2,000 samples
 * took about 0.45 ms and 6,000 about 2.3 ms in one call (measured on the
 * shipped wasm under Node), against a 2.67 ms render quantum, so a bank is
 * freed a few hundred entries per message instead.
 */
const RETIRED_BANK_RELEASE_ENTRIES = 256;

/**
 * Disposed processors whose engine still holds a bank, kept reachable so
 * neither the processor nor its engine is collected (and its finalizer run, in
 * one unbounded free) before the host's paced release reaches done.
 */
const drainingProcessors = new Set<LevainProcessor>();

class LevainProcessor extends AudioWorkletProcessor {
    _instance: LevainInstance | null = null;
    _memory: WebAssembly.Memory | null = null;
    _ready = false;
    _clock = createWorkletFrameClock();
    _faulted = false;
    // The message of the fault that set `_faulted`, posted again to a host that asks after it.
    _faultMessage: string | null = null;
    _disposed = false;
    // Set when a disposal-release step threw: the engine can no longer be
    // trusted, so it is never freed from here.
    _disposalPoisoned = false;
    _bypassed = false;
    _pendingMessages: LevainMsg[] = [];
    _bankKey: string | null = null;
    _bankRole: BankRole | null = null;
    _bankLoadToken: number | null = null;
    _nextZoneDescriptor = 0;
    // A follower's `commitSampleBank` that arrived before the owner's bank
    // published; it commits once the shared bank attaches.
    _pendingBankCommit = false;
    // Load token of the commit whose displaced bank still waits in the engine's
    // retired slot; a `releaseRetiredBank` for any other token frees nothing.
    _retiredBankToken: number | null = null;
    private _renderOutput: LevainRenderOutput | null = null;
    _uploadWindow: LevainUploadWindow;
    private _events: LevainEventQueue;

    constructor(...args: unknown[]) {
        super();
        this._events = new LevainEventQueue((message) => this._dispatch(message));
        this._uploadWindow = new LevainUploadWindow(this.port);
        const wasmModule: WasmModuleSlot = { module: resolveProcessorWasmModule(args[0]) };
        this.port.onmessage = (event: MessageEvent<LevainMsg>) => {
            this._receiveMessage(event.data, wasmModule);
        };
    }

    _receiveMessage(msg: LevainMsg, wasmModule: WasmModuleSlot): void {
        if (this._handleTerminalMessage(msg)) {
            return;
        }
        try {
            this._acceptMessage(msg, wasmModule);
        } catch (error) {
            if (msg.type === 'init') {
                wasmModule.module = null;
            }
            this._handleMessageError(error);
        }
    }

    _handleTerminalMessage(msg: LevainMsg): boolean {
        if (msg.type === 'dispose') {
            this._dispose();
            return true;
        }
        if (msg.type === 'releaseDisposedBanks') {
            if (this._disposed) {
                this._releaseDisposedBanks();
            }
            return true;
        }
        if (this._disposed) {
            return true;
        }
        if (!this._faulted) {
            return false;
        }
        if (this._shouldAnswerAfterFault(msg)) {
            this._answerAfterFault();
        }
        return true;
    }

    _shouldAnswerAfterFault(msg: LevainMsg): boolean {
        return (
            msg.type === 'beginSampleBank' || msg.type === 'releaseRetiredBank' || (msg.type === 'init' && !this._ready)
        );
    }

    _acceptMessage(msg: LevainMsg, wasmModule: WasmModuleSlot): void {
        if (msg.type === 'init') {
            if (this._ready) {
                return;
            }
            if (!wasmModule.module) {
                throw new TypeError('LevainProcessor requires a compiled WASM module');
            }
            this._initWasm(wasmModule.module);
            wasmModule.module = null;
            return;
        }
        if (!this._ready) {
            this._pendingMessages.push(msg);
            return;
        }
        if (!this._faulted) {
            this._handleMessage(msg);
        }
    }

    _handleMessageError(error: unknown): void {
        // A throw here is an OOM, a malformed message, or a wasm trap
        // left by an earlier panic — and a trap arrives with no message
        // at all, so the three are not distinguishable from this side.
        // Sample-bank failures are transactional and reject only that
        // load. Throws elsewhere mean the instance can no longer be
        // trusted and fault it permanently.
        console.error('LevainProcessor error:', error);
        if (this._bankRole) {
            this._rejectBankLoad(error);
        } else {
            this._faultWithError(error);
        }
    }

    _initWasm(wasmModule: WebAssembly.Module): void {
        const wasmExports = initSync({ module: wasmModule });
        this._memory = wasmExports.memory;
        this._instance = new LevainInstance(sampleRate, 64);
        this._renderOutput = new LevainRenderOutput(this._instance, wasmExports.memory);
        this._ready = true;

        const pendingMessages = this._pendingMessages;
        this._pendingMessages = [];
        for (const msg of pendingMessages) {
            try {
                this._handleMessage(msg);
            } catch (error) {
                this._handleMessageError(error);
            }
            if (this._faulted) {
                return;
            }
        }

        this.port.postMessage({ type: 'ready' });
    }

    _beginSampleBank(bankKey: string, instrumentId: string, loadToken: number): void {
        const inst = this._instance;
        if (
            !inst ||
            bankKey.length === 0 ||
            instrumentId.length === 0 ||
            !Number.isSafeInteger(loadToken) ||
            loadToken <= 0
        ) {
            throw new Error('Levain sample bank identity and load token must be valid');
        }

        this._leaveBankLoad(new Error('Levain sample bank load was superseded'));
        // Begins by freeing any retired bank, the one the leave above just
        // retired included, so none is left to release.
        inst.begin_sample_bank(instrumentId);
        this._retiredBankToken = null;
        this._bankKey = bankKey;
        this._bankLoadToken = loadToken;
        this._nextZoneDescriptor = 0;
        this._pendingBankCommit = false;

        const inFlight = inFlightBanks.get(bankKey);
        if (inFlight) {
            this._bankRole = 'follower';
            inFlight.followers.add(this);
            const ownerLoadToken = inFlight.owner._bankLoadToken;
            if (
                !Number.isSafeInteger(ownerLoadToken) ||
                ownerLoadToken === null ||
                ownerLoadToken <= 0 ||
                ownerLoadToken === loadToken
            ) {
                throw new Error('Levain shared bank lost its owner load token');
            }
            this._postSampleBankUploadDecision(loadToken, false, ownerLoadToken);
            return;
        }
        if (inst.attach_sample_bank(bankKey)) {
            this._bankRole = 'ready';
            this._postSampleBankUploadDecision(loadToken, false);
            return;
        }

        this._bankRole = 'owner';
        inFlightBanks.set(bankKey, { owner: this, followers: new Set() });
        this._postSampleBankUploadDecision(loadToken, true);
    }

    _postSampleBankUploadDecision(loadToken: number, uploadRequired: boolean, ownerLoadToken?: number): void {
        if (ownerLoadToken !== undefined) {
            this.port.postMessage({ type: 'sampleBankUploadDecision', loadToken, uploadRequired, ownerLoadToken });
            return;
        }
        this.port.postMessage({ type: 'sampleBankUploadDecision', loadToken, uploadRequired });
    }

    _completeSampleBankLoad(loadToken: number): void {
        this._retiredBankToken = loadToken;
        this._bankKey = null;
        this._bankRole = null;
        this._bankLoadToken = null;
        this._pendingBankCommit = false;
        this.port.postMessage({ type: 'sampleBankLoaded', loadToken });
    }

    /**
     * Commit the staged bank once its zone tables are sealed. Builds nothing:
     * the tables were computed off the render thread and staged in chunks. The
     * engine refuses a bank whose tables are not sealed.
     */
    _commitSampleBank(): void {
        const inst = this._instance;
        if (!inst) {
            return;
        }
        if (this._bankRole === 'follower') {
            this._pendingBankCommit = true;
            return;
        }
        if (this._bankRole === 'ready') {
            this._commitReadyBank(inst);
            return;
        }
        if (this._bankRole === 'owner') {
            this._commitOwnerBank(inst);
        }
    }

    _commitReadyBank(inst: LevainInstance): void {
        const loadToken = this._bankLoadToken;
        if (loadToken === null) {
            throw new Error('Levain sample bank lost its load token before commit');
        }
        if (!inst.commit_sample_bank()) {
            throw new Error('Levain DSP could not commit the staged sample bank');
        }
        this._completeSampleBankLoad(loadToken);
    }

    _commitOwnerBank(inst: LevainInstance): void {
        const bankKey = this._bankKey;
        if (!bankKey) {
            throw new Error('Levain sample bank ownership changed before publication');
        }
        const inFlight = inFlightBanks.get(bankKey);
        if (!inFlight || inFlight.owner !== this) {
            throw new Error('Levain sample bank ownership changed before publication');
        }
        const loadToken = this._bankLoadToken;
        if (loadToken === null) {
            throw new Error('Levain sample bank lost its load token before publication');
        }
        if (!inst.publish_sample_bank(bankKey)) {
            throw new Error('Levain DSP could not publish the decoded sample bank');
        }
        if (!inst.commit_sample_bank()) {
            throw new Error('Levain DSP could not commit the staged sample bank');
        }
        inFlightBanks.delete(bankKey);
        for (const follower of inFlight.followers) {
            follower._completeSharedBank(bankKey);
        }
        this._completeSampleBankLoad(loadToken);
    }

    _completeSharedBank(bankKey: string): void {
        if (this._faulted || this._bankKey !== bankKey || this._bankRole !== 'follower') {
            return;
        }
        try {
            const inst = this._instance;
            if (!inst || !inst.attach_sample_bank(bankKey)) {
                throw new Error('Levain DSP could not attach the published sample bank');
            }
            this._bankRole = 'ready';
            const commitPending = this._pendingBankCommit;
            this._pendingBankCommit = false;
            if (commitPending) {
                this._commitSampleBank();
            }
        } catch (error) {
            this._rejectBankLoad(error);
        }
    }

    /**
     * `ownerEnded` marks a follower rejected only because the load it waited on
     * ended: the follower's own processor is healthy, so its host can load again.
     */
    _rejectBankLoad(error: unknown, ownerEnded = false): void {
        const loadToken = this._bankLoadToken;
        try {
            this._leaveBankLoad(error);
        } finally {
            const message = {
                type: 'sampleBankError',
                loadToken,
                message: error instanceof Error ? error.message : String(error),
            };
            this.port.postMessage(ownerEnded ? { ...message, ownerEnded } : message);
        }
    }

    _faultWithError(error: unknown): void {
        this._faulted = true;
        this._faultMessage = error instanceof Error ? error.message : String(error);
        this._pendingMessages.length = 0;
        this._leaveBankLoad(error);
        this.port.postMessage({ type: 'error', message: this._faultMessage });
    }

    /**
     * A faulted processor that is not disposed answers `beginSampleBank`,
     * `releaseRetiredBank` and `dispose` and drops every other message, so a
     * host that registered its port listener after the fault posted `error`
     * never saw it. A load that begins, or a release loop that asks, gets the
     * fault posted again: that is the only way either sees that no answer will
     * come. Once disposed it posts no `error`; see ADR 0052's Message contract.
     */
    _answerAfterFault(): void {
        this.port.postMessage({ type: 'error', message: this._faultMessage });
    }

    _dispose(): void {
        if (this._disposed) {
            this.port.postMessage({ type: 'disposed' });
            return;
        }
        this._disposed = true;
        if (this._instance) {
            drainingProcessors.add(this);
        }
        this._pendingMessages = [];
        this._events.clear();
        try {
            this._leaveBankLoad(new Error('Levain processor was disposed during sample loading'));
            try {
                this._instance?.all_notes_off();
            } catch (error) {
                console.error('LevainProcessor disposal note release failed:', error);
            }
        } finally {
            this.port.postMessage({ type: 'disposed' });
        }
    }

    /**
     * One bounded step of emptying a disposed engine, in the order that leaves
     * nothing bank-sized for `free()`: release the retired bank, retire the
     * sounding one, and only then free the engine. The answer is `done` once
     * the engine is gone, or poisoned by a throwing step and left unfreed.
     */
    _releaseDisposedBanks(): void {
        const inst = this._instance;
        if (!inst || this._disposalPoisoned) {
            this._finishDisposalRelease();
            return;
        }
        try {
            if (inst.has_retired_bank()) {
                inst.release_retired_bank(RETIRED_BANK_RELEASE_ENTRIES);
            } else if (!inst.retire_sample_bank()) {
                this._instance = null;
                this._renderOutput = null;
                inst.free();
                this._finishDisposalRelease();
                return;
            }
        } catch (error) {
            console.error('LevainProcessor disposal release failed:', error);
            this._disposalPoisoned = true;
            this._finishDisposalRelease();
            return;
        }
        this.port.postMessage({ type: 'disposedBanksReleased', done: false });
    }

    _finishDisposalRelease(): void {
        drainingProcessors.delete(this);
        this.port.postMessage({ type: 'disposedBanksReleased', done: true });
    }

    _leaveBankLoad(error: unknown): void {
        const bankKey = this._bankKey;
        const loadToken = this._bankLoadToken;
        const inFlight = bankKey ? inFlightBanks.get(bankKey) : undefined;
        this._bankKey = null;
        this._bankRole = null;
        this._bankLoadToken = null;
        this._pendingBankCommit = false;
        if (bankKey && inFlight?.owner === this) {
            inFlightBanks.delete(bankKey);
            for (const follower of inFlight.followers) {
                try {
                    follower._rejectBankLoad(error, true);
                } catch (followerError) {
                    console.error('LevainProcessor follower cleanup failed:', followerError);
                }
            }
        } else {
            inFlight?.followers.delete(this);
        }
        try {
            // The abort retires the staged bank instead of freeing it, an open
            // sample or zone-table reservation with it, so the host's release
            // loop for this load's token frees it in steps.
            if (this._instance?.abort_sample_bank()) {
                this._retiredBankToken = loadToken;
            }
        } catch (abortError) {
            console.error('LevainProcessor sample-bank abort failed:', abortError);
        }
    }

    _enqueue(msg: LevainQueued): void {
        this._events.enqueue(msg);
    }

    get _queue(): LevainQueued[] {
        return this._events.queue;
    }

    get _queueHead(): number {
        return this._events.head;
    }

    _discardQueuedNotes(): void {
        this._events.discardQueuedNotes();
    }

    _discardQueuedStoredControllers(): void {
        this._events.discardQueuedStoredControllers();
    }

    _handleMessage(msg: LevainMsg): void {
        if (
            (msg.type === 'noteOn' || msg.type === 'noteOff' || msg.type === 'noteExpression' || msg.type === 'cc') &&
            msg.sampleFrame !== undefined &&
            msg.sampleFrame >= nextWorkletFrame(this._clock, currentFrame)
        ) {
            // `>=`, not `>`: a message at exactly this frame still queues, so it
            // cannot dispatch at once and overtake one already queued for it. The
            // next `process()` drains it before rendering, so it sounds no later.
            this._enqueue({ ...msg, sampleFrame: msg.sampleFrame });
            return;
        }
        if (msg.type === 'cc' && msg.stored !== true) {
            // A controller applying now is the newer move of that controller:
            // an older framed one still queued would drain after it and win.
            // A move stored playback posted speaks only for stored playback: it
            // leaves a performer's queued moves alone, and `discardStoredCc`,
            // sent before it, clears the stored ones.
            this._events.discardQueuedController(msg.cc);
        }
        this._dispatch(msg);
    }

    _dispatch(msg: LevainInboundMessage): void {
        dispatchLevainMessage(this, msg);
    }

    /** Whether a sample upload message for `loadToken` is this processor's to apply: only the current load's owner uploads PCM. */
    _ownsUpload(loadToken: number): boolean {
        return loadToken === this._bankLoadToken && this._bankRole !== 'follower' && this._bankRole !== 'ready';
    }

    /**
     * One bounded step of freeing the bank a commit displaced. Answers every
     * request, so the host's loop always ends: a request for a load whose
     * retiree is already gone, or was replaced by a newer commit's, is `done`
     * without touching the engine.
     */
    _releaseRetiredBank(inst: LevainInstance, loadToken: number): void {
        let done = true;
        if (loadToken === this._retiredBankToken) {
            done = inst.release_retired_bank(RETIRED_BANK_RELEASE_ENTRIES);
            if (done) {
                this._retiredBankToken = null;
            }
        }
        this.port.postMessage({ type: 'retiredBankReleased', loadToken, done });
    }

    _drainQueue(limitFrame: number, inclusive = false): void {
        this._events.drain(limitFrame, inclusive);
    }

    _renderOrDrain(output: LevainOutput, blockStart: number): void {
        const frames = output[0].length;
        const processFrames = Math.min(frames, 4096);
        const blockEnd = blockStart + frames;

        // Due controllers still apply while bypassed, so a newer immediate
        // controller cannot be overwritten when the device leaves bypass.
        const renderOutput = this._renderOutput;
        if (this._bypassed || !this._memory || !renderOutput) {
            this._events.drain(blockEnd);
            return;
        }

        try {
            if (processFrames > 0) {
                this._events.drain(blockStart, true);
            }

            const next = this._events.queue[this._events.head];
            if (processFrames > 0 && next && Math.ceil(next.sampleFrame - blockStart) < processFrames) {
                this._events.renderSpans(renderOutput, output, blockStart, processFrames);
            } else {
                renderOutput.writeQuantum(output, processFrames);
            }
            this._events.drain(blockEnd);
        } catch (error) {
            this._faultWithError(error);
        }
    }

    process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
        const blockStart = advanceWorkletFrameClock(this._clock, currentFrame, WORKLET_RENDER_QUANTUM_FRAMES);
        if (this._disposed) {
            return false;
        }
        if (!this._ready || !this._instance || this._faulted) {
            return true;
        }

        const output = outputs[0];
        if (!hasLevainOutput(output)) {
            return true;
        }

        this._renderOrDrain(output, blockStart);
        return true;
    }
}

registerProcessor('levain-processor', LevainProcessor);
