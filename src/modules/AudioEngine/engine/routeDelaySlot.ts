import { logger } from '#/infra/logger/appLogger';

/**
 * Equal-time linear crossfade duration (seconds) for live route-delay changes.
 * Short enough to feel immediate yet long enough to span a render quantum
 * without clicking or dropping audio.
 */
export const ROUTE_DELAY_CROSSFADE_SECONDS = 0.01;

/** Margin (seconds) after the ramp ends before tearing down faded-out nodes. */
export const ROUTE_DELAY_CROSSFADE_TEARDOWN_MARGIN_SECONDS = 0.02;

/** Minimum DelayNode capacity (seconds) allocated when a non-zero delay is active. */
export const ROUTE_DELAY_MIN_MAX_SECONDS = 1;

const DELAY_EPSILON_SECONDS = 1e-7;

export type RouteDelayDestinationErrorPhase = 'before-change' | 'restored' | 'rollback-failed';

export class RouteDelayDestinationError extends Error {
    constructor(
        public readonly phase: RouteDelayDestinationErrorPhase,
        public readonly cause: unknown,
        public readonly rollbackError?: unknown
    ) {
        super(cause instanceof Error ? cause.message : String(cause));
        this.name = 'RouteDelayDestinationError';
    }
}

type FadingBranch = {
    delay: DelayNode | null;
    gain: GainNode;
    destination: AudioNode;
    timer: ReturnType<typeof setTimeout>;
};

function safeDisconnectEdge(source: AudioNode, target: AudioNode): void {
    try {
        source.disconnect(target);
    } catch (error) {
        logger.debug('[RouteDelaySlot] Ignored disconnect edge error during teardown', error);
    }
}

function safeDisconnectNode(node: AudioNode): void {
    try {
        node.disconnect();
    } catch (error) {
        logger.debug('[RouteDelaySlot] Ignored disconnect node error during teardown', error);
    }
}

function sanitizeDelaySeconds(delaySeconds: number): number {
    if (!Number.isFinite(delaySeconds) || delaySeconds <= 0) {
        return 0;
    }
    return delaySeconds;
}

/**
 * Manages the routing edge `source -> [DelayNode] -> destination` for live
 * Web Audio PDC route delays.
 *
 * Zero-delay steady state keeps a direct `source.connect(destination)` with no
 * `DelayNode` and no extra `GainNode`. Stopped transitions apply immediately;
 * playing transitions perform a ~10 ms equal-time linear crossfade between the
 * outgoing and incoming branches, collapsing back to direct wiring once a fade
 * to zero settles.
 */
export class RouteDelaySlot {
    private readonly _context: AudioContext;
    private _source: AudioNode;
    private readonly _outgoingSources = new Set<AudioNode>();
    private _destination: AudioNode | null = null;
    private _delaySeconds = 0;
    private _activeDelay: DelayNode | null = null;
    private _activeDelayMaxSeconds = 0;
    private _activeGain: GainNode | null = null;
    private readonly _fadingBranches = new Set<FadingBranch>();
    private _settleTimer: ReturnType<typeof setTimeout> | null = null;
    private _generation = 0;
    private _disposed = false;

    constructor(params: { context: AudioContext; source: AudioNode; destination?: AudioNode | null }) {
        this._context = params.context;
        this._source = params.source;
        if (params.destination) {
            params.source.connect(params.destination);
            this._destination = params.destination;
        }
    }

    public getDelaySeconds(): number {
        return this._delaySeconds;
    }

    public getDestination(): AudioNode | null {
        return this._destination;
    }

    public setDelay(nextDelaySeconds: number, options: { crossfade: boolean }): void {
        if (this._disposed) {
            return;
        }
        const nextDelay = sanitizeDelaySeconds(nextDelaySeconds);
        const target = this._destination;
        if (!target) {
            this._delaySeconds = nextDelay;
            return;
        }
        const delayUnchanged = Math.abs(nextDelay - this._delaySeconds) < DELAY_EPSILON_SECONDS;
        if (delayUnchanged) {
            // Still materialize a non-zero delay branch if delay was stored while detached.
            if (nextDelay === 0 || this._activeDelay !== null) {
                return;
            }
        }
        if (options.crossfade && !delayUnchanged) {
            this.applyCrossfadedDelay(nextDelay, target);
            return;
        }
        this.applyImmediateDelay(nextDelay, target);
    }

    public setDestination(nextDestination: AudioNode | null, options?: { tolerateDisconnectError?: boolean }): void {
        if (this._disposed || this._destination === nextDestination) {
            return;
        }
        const previousDestination = this._destination;
        if (nextDestination === null) {
            this.detachDestination(previousDestination);
            return;
        }

        // Settle any in-flight crossfade so destination rollback operates on one clean edge.
        this.settleCrossfadeForDestinationSwitch();

        // If a non-zero delay was set while destination was null, construct it now.
        if (this._delaySeconds > 0 && this._activeDelay === null) {
            this.materializePendingDelay(nextDestination);
            return;
        }

        this.switchTailDestination(previousDestination, nextDestination, options?.tolerateDisconnectError === true);
        this._destination = nextDestination;
    }

    private detachDestination(previousDestination: AudioNode | null): void {
        this.cancelTimersAndFadingBranches();
        const activeDelay = this._activeDelay;
        const activeGain = this._activeGain;
        const entry = activeDelay ?? activeGain;
        if (entry) {
            for (const source of this.allSources()) {
                safeDisconnectEdge(source, entry);
            }
            this.teardownBranchNodes(activeDelay, activeGain, previousDestination);
            this._activeDelay = null;
            this._activeDelayMaxSeconds = 0;
            this._activeGain = null;
        } else if (previousDestination) {
            this.disconnectTailNodes(previousDestination, true);
        }
        this._destination = null;
    }

    private materializePendingDelay(nextDestination: AudioNode): void {
        const { delayNode, maxDelaySeconds } = this.createDelayNode(this._delaySeconds);
        const gainNode = this.createUnityGainNode();
        const connectedSources: AudioNode[] = [];
        try {
            gainNode.connect(nextDestination);
            for (const source of this.allSources()) {
                source.connect(delayNode);
                connectedSources.push(source);
            }
            delayNode.connect(gainNode);
        } catch (error) {
            for (const source of connectedSources) {
                safeDisconnectEdge(source, delayNode);
            }
            safeDisconnectEdge(delayNode, gainNode);
            safeDisconnectEdge(gainNode, nextDestination);
            safeDisconnectNode(delayNode);
            safeDisconnectNode(gainNode);
            throw new RouteDelayDestinationError('before-change', error);
        }
        this._activeDelay = delayNode;
        this._activeDelayMaxSeconds = maxDelaySeconds;
        this._activeGain = gainNode;
        this._destination = nextDestination;
    }

    private disconnectTailNodes(destination: AudioNode, tolerateError: boolean): void {
        const nodes = this._activeGain ? [this._activeGain] : this.allSources();
        for (const node of nodes) {
            if (tolerateError) {
                safeDisconnectEdge(node, destination);
            } else {
                node.disconnect(destination);
            }
        }
    }

    private connectTailNodes(destination: AudioNode): void {
        const nodes = this._activeGain ? [this._activeGain] : this.allSources();
        for (const node of nodes) {
            node.connect(destination);
        }
    }

    private switchTailDestination(
        previousDestination: AudioNode | null,
        nextDestination: AudioNode,
        tolerateDisconnectError: boolean
    ): void {
        let disconnectedPrevious = false;
        try {
            if (previousDestination) {
                this.disconnectTailNodes(previousDestination, tolerateDisconnectError);
                disconnectedPrevious = true;
            }
            this.connectTailNodes(nextDestination);
        } catch (error) {
            if (!disconnectedPrevious) {
                throw new RouteDelayDestinationError('before-change', error);
            }
            try {
                this.disconnectTailNodes(nextDestination, true);
                if (previousDestination) {
                    this.connectTailNodes(previousDestination);
                }
            } catch (rollbackError) {
                throw new RouteDelayDestinationError('rollback-failed', error, rollbackError);
            }
            throw new RouteDelayDestinationError('restored', error);
        }
    }

    /**
     * Attach a replacement source (e.g. during a pre/post send-tap crossfade)
     * while keeping the previous source feeding the slot until `detachSource`.
     */
    public attachSource(nextSource: AudioNode): void {
        if (this._disposed || this._source === nextSource) {
            return;
        }
        const previousSource = this._source;
        this._outgoingSources.add(previousSource);
        this._outgoingSources.delete(nextSource);
        this._source = nextSource;

        const entry = this.currentEntryNode();
        if (entry) {
            nextSource.connect(entry);
        }
        for (const branch of this._fadingBranches) {
            nextSource.connect(branch.delay ?? branch.gain);
        }
    }

    /**
     * Disconnect and forget a previously attached source after its upstream
     * crossfade finishes.
     */
    public detachSource(oldSource: AudioNode): void {
        if (oldSource === this._source) {
            return;
        }
        this._outgoingSources.delete(oldSource);
        const entry = this.currentEntryNode();
        if (entry) {
            safeDisconnectEdge(oldSource, entry);
        }
        for (const branch of this._fadingBranches) {
            safeDisconnectEdge(oldSource, branch.delay ?? branch.gain);
        }
    }

    public dispose(options?: { keepSourceEdge?: boolean }): void {
        if (this._disposed) {
            return;
        }
        this._disposed = true;
        this._generation += 1;
        this.cancelTimersAndFadingBranches();
        const destination = this._destination;
        const activeDelay = this._activeDelay;
        const activeGain = this._activeGain;
        const sources = this.allSources();
        this._destination = null;
        this._activeDelay = null;
        this._activeDelayMaxSeconds = 0;
        this._activeGain = null;
        this._outgoingSources.clear();
        this._delaySeconds = 0;

        const entry = activeDelay ?? activeGain;
        if (entry) {
            if (!options?.keepSourceEdge) {
                for (const source of sources) {
                    safeDisconnectEdge(source, entry);
                }
            }
            this.teardownBranchNodes(activeDelay, activeGain, destination);
            return;
        }

        if (destination && !options?.keepSourceEdge) {
            // Propagate disconnect failures on the owned direct edge so engine
            // fault-continuation tests and reset aggregates observe them.
            for (const source of sources) {
                source.disconnect(destination);
            }
        }
    }

    private allSources(): AudioNode[] {
        if (this._outgoingSources.size === 0) {
            return [this._source];
        }
        return [this._source, ...this._outgoingSources];
    }

    private currentEntryNode(): AudioNode | null {
        return this._activeDelay ?? this._activeGain ?? this._destination;
    }

    private createDelayNode(delaySeconds: number): { delayNode: DelayNode; maxDelaySeconds: number } {
        const maxDelaySeconds = Math.max(ROUTE_DELAY_MIN_MAX_SECONDS, delaySeconds);
        const delayNode = this._context.createDelay(maxDelaySeconds);
        delayNode.delayTime.value = delaySeconds;
        return { delayNode, maxDelaySeconds };
    }

    private createUnityGainNode(): GainNode {
        const gainNode = this._context.createGain();
        gainNode.gain.value = 1;
        return gainNode;
    }

    private clearSettleTimer(): void {
        if (this._settleTimer !== null) {
            clearTimeout(this._settleTimer);
            this._settleTimer = null;
        }
    }

    private teardownFadingBranch(branch: FadingBranch): void {
        clearTimeout(branch.timer);
        if (!this._fadingBranches.delete(branch)) {
            return;
        }
        const entry = branch.delay ?? branch.gain;
        for (const source of this.allSources()) {
            safeDisconnectEdge(source, entry);
        }
        if (branch.delay) {
            safeDisconnectEdge(branch.delay, branch.gain);
            safeDisconnectNode(branch.delay);
        }
        safeDisconnectEdge(branch.gain, branch.destination);
        safeDisconnectNode(branch.gain);
    }

    private cancelTimersAndFadingBranches(): void {
        this.clearSettleTimer();
        const branches = [...this._fadingBranches];
        for (const branch of branches) {
            clearTimeout(branch.timer);
        }
        for (const branch of branches) {
            this.teardownFadingBranch(branch);
        }
    }

    private settleCrossfadeForDestinationSwitch(): void {
        const destination = this._destination;
        this._generation += 1;
        this.cancelTimersAndFadingBranches();
        if (!destination || !this._activeGain) {
            return;
        }
        const now = this._context.currentTime;
        if (this._activeDelay === null) {
            // Collapse transient zero-delay fade gain back to direct source -> destination.
            const oldGain = this._activeGain;
            for (const source of this.allSources()) {
                source.connect(destination);
                safeDisconnectEdge(source, oldGain);
            }
            safeDisconnectEdge(oldGain, destination);
            safeDisconnectNode(oldGain);
            this._activeGain = null;
            return;
        }
        const param = this._activeGain.gain;
        param.cancelScheduledValues(now);
        param.setValueAtTime(1, now);
        param.value = 1;
    }

    private teardownBranchNodes(delay: DelayNode | null, gain: GainNode | null, destination: AudioNode | null): void {
        if (delay && gain) {
            safeDisconnectEdge(delay, gain);
        }
        if (gain && destination) {
            safeDisconnectEdge(gain, destination);
        }
        if (delay) {
            safeDisconnectNode(delay);
        }
        if (gain) {
            safeDisconnectNode(gain);
        }
    }

    private applyImmediateDelay(nextDelay: number, destination: AudioNode): void {
        this._generation += 1;
        this.cancelTimersAndFadingBranches();
        const now = this._context.currentTime;
        const sources = this.allSources();

        if (nextDelay === 0) {
            const oldDelay = this._activeDelay;
            const oldGain = this._activeGain;
            const oldEntry = oldDelay ?? oldGain;
            if (oldEntry) {
                for (const source of sources) {
                    source.connect(destination);
                    safeDisconnectEdge(source, oldEntry);
                }
                this.teardownBranchNodes(oldDelay, oldGain, destination);
                this._activeDelay = null;
                this._activeDelayMaxSeconds = 0;
                this._activeGain = null;
            }
            this._delaySeconds = 0;
            return;
        }

        if (this._activeDelay && this._activeGain && this._activeDelayMaxSeconds >= nextDelay) {
            this._activeDelay.delayTime.cancelScheduledValues(now);
            this._activeDelay.delayTime.setValueAtTime(nextDelay, now);
            this._activeDelay.delayTime.value = nextDelay;
            this._activeGain.gain.cancelScheduledValues(now);
            this._activeGain.gain.setValueAtTime(1, now);
            this._activeGain.gain.value = 1;
            this._delaySeconds = nextDelay;
            return;
        }

        const oldDelay = this._activeDelay;
        const oldGain = this._activeGain;
        const { delayNode: newDelay, maxDelaySeconds } = this.createDelayNode(nextDelay);
        const newGain = this.createUnityGainNode();
        newDelay.connect(newGain);
        newGain.connect(destination);
        const oldEntry = oldDelay ?? oldGain ?? destination;
        for (const source of sources) {
            source.connect(newDelay);
            safeDisconnectEdge(source, oldEntry);
        }
        this.teardownBranchNodes(oldDelay, oldGain, destination);
        this._activeDelay = newDelay;
        this._activeDelayMaxSeconds = maxDelaySeconds;
        this._activeGain = newGain;
        this._delaySeconds = nextDelay;
    }

    private applyCrossfadedDelay(nextDelay: number, destination: AudioNode): void {
        const generation = ++this._generation;
        this.clearSettleTimer();
        const now = this._context.currentTime;
        const end = now + ROUTE_DELAY_CROSSFADE_SECONDS;
        const teardownMs = (ROUTE_DELAY_CROSSFADE_SECONDS + ROUTE_DELAY_CROSSFADE_TEARDOWN_MARGIN_SECONDS) * 1000;
        const sources = this.allSources();

        // Prepare outgoing fading branch.
        let outDelay: DelayNode | null = null;
        let outGain: GainNode;
        if (this._activeGain) {
            outDelay = this._activeDelay;
            outGain = this._activeGain;
            outGain.gain.cancelScheduledValues(now);
            outGain.gain.setValueAtTime(outGain.gain.value, now);
            outGain.gain.linearRampToValueAtTime(0, end);
        } else {
            outGain = this._context.createGain();
            outGain.gain.value = 1;
            outGain.gain.setValueAtTime(1, now);
            outGain.gain.linearRampToValueAtTime(0, end);
            outGain.connect(destination);
            for (const source of sources) {
                source.connect(outGain);
                safeDisconnectEdge(source, destination);
            }
        }

        const fadingBranch: FadingBranch = {
            delay: outDelay,
            gain: outGain,
            destination,
            timer: setTimeout(() => {
                this.teardownFadingBranch(fadingBranch);
            }, teardownMs),
        };
        this._fadingBranches.add(fadingBranch);

        // Build incoming branch ramping 0 -> 1 over the same window.
        const inGain = this._context.createGain();
        inGain.gain.value = 0;
        inGain.gain.setValueAtTime(0, now);
        inGain.gain.linearRampToValueAtTime(1, end);

        if (nextDelay > 0) {
            const { delayNode: inDelay, maxDelaySeconds } = this.createDelayNode(nextDelay);
            inDelay.connect(inGain);
            inGain.connect(destination);
            for (const source of sources) {
                source.connect(inDelay);
            }
            this._activeDelay = inDelay;
            this._activeDelayMaxSeconds = maxDelaySeconds;
            this._activeGain = inGain;
            this._delaySeconds = nextDelay;
            return;
        }

        inGain.connect(destination);
        for (const source of sources) {
            source.connect(inGain);
        }
        this._activeDelay = null;
        this._activeDelayMaxSeconds = 0;
        this._activeGain = inGain;
        this._delaySeconds = 0;
        this.scheduleZeroDelaySettle(inGain, destination, generation, teardownMs);
    }

    private scheduleZeroDelaySettle(
        inGain: GainNode,
        destination: AudioNode,
        generation: number,
        teardownMs: number
    ): void {
        this._settleTimer = setTimeout(() => {
            this._settleTimer = null;
            if (
                this._disposed ||
                this._generation !== generation ||
                this._delaySeconds !== 0 ||
                this._activeDelay !== null ||
                this._activeGain !== inGain ||
                this._destination !== destination
            ) {
                return;
            }
            for (const source of this.allSources()) {
                source.connect(destination);
                safeDisconnectEdge(source, inGain);
            }
            safeDisconnectEdge(inGain, destination);
            safeDisconnectNode(inGain);
            this._activeGain = null;
        }, teardownMs);
    }
}
