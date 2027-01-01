import { RouteDelayDestinationError, RouteDelaySlot } from './routeDelaySlot';
import { RuntimeGraphMutationFailure, RuntimeGraphMutationRejected } from './trackRuntimeGraphMutation';

import type { TrackChannelStrip } from '../models/AudioEngineState';

export type TrackOutputRoutingHost = Readonly<{
    context: AudioContext;
    trackId: string;
    strip: TrackChannelStrip;
    masterGainNode: GainNode;
    getBusGainNode: (id: string) => GainNode | undefined;
    getTrackGainNode: (id: string) => GainNode | undefined;
    getAdjustmentBusForTrack?: (trackId: string) => AudioNode | null;
}>;

export class TrackOutputRoutingOwner {
    private readonly _host: TrackOutputRoutingHost;
    private readonly _outputDelaySlot: RouteDelaySlot;
    private _outputDestination: AudioNode | null = null;

    constructor(host: TrackOutputRoutingHost) {
        this._host = host;
        this._outputDelaySlot = new RouteDelaySlot({ context: host.context, source: host.strip.carrierGate });
    }

    public setOutputRouteDelay(delaySeconds: number, options: { crossfade: boolean }): void {
        this._outputDelaySlot.setDelay(delaySeconds, options);
    }

    public getOutputRouteDelay(): number {
        return this._outputDelaySlot.getDelaySeconds();
    }

    public setOutput(outputId: string): boolean {
        if (this._host.strip.outputId === outputId) {
            return false;
        }

        let nextDestination: AudioNode;
        try {
            const adjustmentBus = this._host.getAdjustmentBusForTrack?.(this._host.trackId) ?? null;
            nextDestination = adjustmentBus ?? this.getOutputDestination(outputId);
        } catch (error) {
            throw new RuntimeGraphMutationRejected(
                `Track ${this._host.trackId} output ${outputId} could not resolve a live destination`,
                error
            );
        }
        if (this._outputDestination === nextDestination) {
            this._host.strip.outputId = outputId;
            return true;
        }

        try {
            this._outputDelaySlot.setDestination(nextDestination);
        } catch (error) {
            if (error instanceof RouteDelayDestinationError) {
                if (error.phase === 'rollback-failed') {
                    throw new RuntimeGraphMutationFailure(
                        Object.freeze({
                            application: 'needs-reconcile',
                            reason: `Track ${this._host.trackId} output ${outputId} changed before route restoration failed`,
                        }),
                        error.cause,
                        error.rollbackError
                    );
                }
                let detail = 'was restored after a live route failure';
                if (error.phase === 'before-change') {
                    detail = 'failed before changing its live route';
                }
                throw new RuntimeGraphMutationRejected(
                    `Track ${this._host.trackId} output ${outputId} ${detail}`,
                    error.cause
                );
            }
            throw error;
        }

        this._host.strip.outputId = outputId;
        this._outputDestination = nextDestination;
        return true;
    }

    public getDefaultDestination(): AudioNode {
        return this.getOutputDestination(this._host.strip.outputId);
    }

    private getOutputDestination(outputId: string | undefined): AudioNode {
        const { masterGainNode, getBusGainNode, getTrackGainNode } = this._host;
        if (outputId === 'hw_out' || !outputId) {
            return masterGainNode;
        }
        const target = getBusGainNode(outputId) || getTrackGainNode(outputId);
        return target ?? masterGainNode;
    }

    public routeOutput(): void {
        const nextDestination =
            this._host.getAdjustmentBusForTrack?.(this._host.trackId) ?? this.getDefaultDestination();
        if (this._outputDestination === nextDestination) {
            return;
        }
        this._outputDelaySlot.setDestination(nextDestination, { tolerateDisconnectError: true });
        this._outputDestination = nextDestination;
    }

    public dispose(): void {
        this._outputDestination = null;
        this._outputDelaySlot.dispose({ keepSourceEdge: true });
    }

    public retireForDispose(): Array<() => void> {
        this._outputDestination = null;
        return [() => this.dispose()];
    }
}
