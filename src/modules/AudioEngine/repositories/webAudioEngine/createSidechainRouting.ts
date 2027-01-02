import { resolveSidechainInput } from '../../models/SidechainInputByDeviceType';

import type { TrackChannelStrip } from '../../models/AudioEngineState';

/**
 * Ceiling (seconds) on a sidechain key alignment line. PDC values are single-
 * digit milliseconds to low tens; a `DelayNode` allocates its ring buffer from
 * this maximum, so it is generous enough that no realistic chain is clipped and
 * small enough that the buffer stays trivial.
 */
const SIDECHAIN_KEY_MAX_DELAY_SECONDS = 1;

/** Glide span (seconds) for a key-alignment change — one scheduler grain, the
 *  same span the automation ramps use. Stepping `delayTime` resamples the key
 *  and clicks; a short a-rate ramp does not. */
const SIDECHAIN_KEY_DELAY_RAMP_SECONDS = 0.01;

/** Below this (seconds, well under a sample at any rate) a re-resolved key
 *  alignment counts as unchanged and schedules nothing — the alignment refresh
 *  runs every scheduler tick and must not churn AudioParam events. */
const SIDECHAIN_KEY_DELAY_EPSILON_SECONDS = 1e-6;

export type SidechainTapPoint = 'pre-fader' | 'post-fader';

export type SidechainRoute = {
    sourceTrackId: string;
    targetTrackId: string;
    targetDeviceId: string;
    tap?: SidechainTapPoint;
};

/** Resolves the seconds of key delay a wired sidechain route currently needs.
 *  Supplied by the use-case layer (`refreshSidechainAlignment`) so the engine
 *  never reaches into project state for it. */
export type SidechainKeyDelayResolver = (route: SidechainRoute) => number;

type SidechainConnection = SidechainRoute & {
    sourceNode: AudioNode;
    targetNode: AudioNode;
    /** FX-5 — key alignment line sitting between the tap and the route gain. */
    keyDelayNode: DelayNode;
    /** Last value written to {@link keyDelayNode}, so a per-tick refresh that
     *  resolves the same alignment schedules nothing at all. */
    appliedKeyDelaySec: number;
    gainNode: GainNode;
};

type SidechainEdges = {
    sourceNode: AudioNode;
    keyDelayNode?: DelayNode;
    gainNode?: GainNode;
};

export type SidechainRouting = {
    /** Routes waiting for a live source or a compatible target endpoint. */
    readonly pendingRoutes: Map<string, SidechainRoute>;
    connectionCount(): number;
    listConnections(): readonly SidechainRoute[];
    wireRoute(sourceTrackId: string, targetTrackId: string, targetDeviceId: string, tap?: SidechainTapPoint): void;
    unwireRoute(sourceTrackId: string, targetDeviceId: string): void;
    refreshAlignment(keyDelayFor: SidechainKeyDelayResolver): void;
    /** Reconciles incoming and outgoing keys after the strip's graph rebuild. */
    reconnectTrack(trackId: string, strip: TrackChannelStrip): void;
    /** Drops every queued route with the track, or one of its removed devices, at either end. */
    forgetPendingRoutesOf(trackId: string, removedDeviceIds: ReadonlySet<string>): void;
    /** Removes every live route the track feeds or one of its removed devices receives. */
    removeConnectionsOf(trackId: string, removedDeviceIds: ReadonlySet<string>): void;
    /** The graph reset's disconnect effects for every route live when called. */
    resetEffects(): Array<() => void>;
    /** Forgets every live and queued route. */
    clear(): void;
};

export type SidechainRoutingPorts = Readonly<{
    readContext: () => BaseAudioContext;
    isFallback: () => boolean;
    /** The live strip of a track, read per call. */
    readTrackStrip: (trackId: string) => TrackChannelStrip | undefined;
    /** Publishes one runtime-graph generation when the mutation reports a material change. */
    mutateRuntimeGraph: (mutation: () => boolean) => void;
}>;

function routeKey(sourceTrackId: string, targetDeviceId: string): string {
    return `${sourceTrackId}→${targetDeviceId}`;
}

function glideKeyDelay(connection: SidechainConnection, resolved: number, now: number): void {
    const nextSeconds = Math.min(Math.max(resolved, 0), SIDECHAIN_KEY_MAX_DELAY_SECONDS);
    if (Math.abs(nextSeconds - connection.appliedKeyDelaySec) < SIDECHAIN_KEY_DELAY_EPSILON_SECONDS) {
        return;
    }
    // Same anchor-then-ramp idiom the automation writes use: a stepped
    // delayTime resamples the key and clicks, so re-anchor at the live
    // value, drop stale future events, and glide over one grain.
    const param = connection.keyDelayNode.delayTime;
    param.cancelScheduledValues(now);
    param.setValueAtTime(param.value, now);
    param.linearRampToValueAtTime(nextSeconds, now + SIDECHAIN_KEY_DELAY_RAMP_SECONDS);
    connection.appliedKeyDelaySec = nextSeconds;
}

function disconnectConnection(connection: SidechainEdges): void {
    try {
        if (connection.keyDelayNode) {
            connection.sourceNode.disconnect(connection.keyDelayNode);
        }
    } catch {
        // The source edge was already detached by a wider graph teardown.
    }
    try {
        connection.keyDelayNode?.disconnect();
    } catch {
        // The alignment line was already detached by a wider graph teardown.
    }
    try {
        connection.gainNode?.disconnect();
    } catch {
        // The target edge was already detached by a wider graph teardown.
    }
}

type ConnectionMap = Map<string, SidechainConnection>;
type SidechainState = {
    connections: ConnectionMap;
    pendingRoutes: Map<string, SidechainRoute>;
    readContext: SidechainRoutingPorts['readContext'];
    readTrackStrip: SidechainRoutingPorts['readTrackStrip'];
    isFallback: () => boolean;
    keyDelayFor?: SidechainKeyDelayResolver;
};

type RouteEndpoint =
    { state: 'pending' } | { state: 'unsupported' } | { state: 'ready'; sourceNode: AudioNode; targetNode: AudioNode };

function resolveRouteEndpoint(state: SidechainState, route: SidechainRoute): RouteEndpoint {
    const sourceStrip = state.readTrackStrip(route.sourceTrackId);
    const targetStrip = state.readTrackStrip(route.targetTrackId);
    const deviceNode = targetStrip?.deviceNodes.find((device) => device.deviceId === route.targetDeviceId);
    if (deviceNode && !resolveSidechainInput(deviceNode.type)) {
        return { state: 'unsupported' };
    }
    if (!sourceStrip || !deviceNode || deviceNode.inputNode.numberOfInputs < 2) {
        return { state: 'pending' };
    }
    const sourceNode = route.tap === 'post-fader' ? sourceStrip.analyserNode : sourceStrip.preFaderTap;
    return { state: 'ready', sourceNode, targetNode: deviceNode.inputNode };
}

function connectSidechainEdges({
    state,
    route,
    key,
    endpoint,
    deferred,
}: {
    state: SidechainState;
    route: SidechainRoute;
    key: string;
    endpoint: Extract<RouteEndpoint, { state: 'ready' }>;
    deferred: boolean;
}): void {
    const { connections, pendingRoutes, readContext, keyDelayFor } = state;
    const { sourceNode, targetNode } = endpoint;
    const candidate: SidechainEdges = { sourceNode };
    try {
        // Deferred edges must be aligned before the first block can reach the detector.
        const initialDelay = deferred && keyDelayFor ? keyDelayFor(route) : 0;
        const context = readContext();
        const scGain = context.createGain();
        candidate.gainNode = scGain;
        scGain.gain.value = 1;
        const keyDelayNode = context.createDelay(SIDECHAIN_KEY_MAX_DELAY_SECONDS);
        candidate.keyDelayNode = keyDelayNode;
        keyDelayNode.delayTime.value = Math.min(Math.max(initialDelay, 0), SIDECHAIN_KEY_MAX_DELAY_SECONDS);

        sourceNode.connect(keyDelayNode);
        keyDelayNode.connect(scGain);
        scGain.connect(targetNode, 0, 1);
        connections.set(key, {
            ...route,
            sourceNode,
            targetNode,
            keyDelayNode,
            appliedKeyDelaySec: keyDelayNode.delayTime.value,
            gainNode: scGain,
        });
        pendingRoutes.delete(key);
    } catch (error) {
        disconnectConnection(candidate);
        throw error;
    }
}

function applyRoute(state: SidechainState, route: SidechainRoute): boolean {
    const { connections, pendingRoutes } = state;
    const key = routeKey(route.sourceTrackId, route.targetDeviceId);
    const previous = connections.get(key);
    if (previous && previous.targetTrackId !== route.targetTrackId) {
        pendingRoutes.delete(key);
        return false;
    }
    const endpoint = resolveRouteEndpoint(state, route);
    if (
        endpoint.state === 'ready' &&
        previous &&
        previous.sourceNode === endpoint.sourceNode &&
        previous.targetNode === endpoint.targetNode
    ) {
        pendingRoutes.delete(key);
        return false;
    }

    if (endpoint.state === 'unsupported') {
        pendingRoutes.delete(key);
        return removeConnection(connections, key);
    }

    const deferred = pendingRoutes.has(key) || previous !== undefined;
    pendingRoutes.set(key, route);
    const removed = removeConnection(connections, key);
    if (endpoint.state === 'pending') {
        return removed;
    }

    connectSidechainEdges({ state, route, key, endpoint, deferred });
    return true;
}

function replayPendingRoutes(state: SidechainState, trackId?: string): boolean {
    const { pendingRoutes } = state;
    if (pendingRoutes.size === 0) {
        return false;
    }
    const queued = Array.from(pendingRoutes.values());
    let changed = false;
    for (const route of queued) {
        if (trackId !== undefined && route.sourceTrackId !== trackId && route.targetTrackId !== trackId) {
            continue;
        }
        const applied = applyRoute(state, route);
        changed = applied || changed;
    }
    return changed;
}

function removeConnection(connections: ConnectionMap, key: string): boolean {
    const connection = connections.get(key);
    if (!connection) {
        return false;
    }
    disconnectConnection(connection);
    connections.delete(key);
    return true;
}

/**
 * FX-5 — re-resolve every wired route's key alignment and glide the delay
 * lines onto it. Called on wire and once per scheduler tick, so a mid-session
 * latency push (a native plugin reporting a new lookahead, a device added or
 * bypassed) lands within one grain instead of holding a stale alignment for
 * the rest of the session. Nothing is cached across calls beyond the value
 * last written, which exists purely to keep an unchanged alignment from
 * scheduling AudioParam events every tick.
 */
function refreshAlignment(state: SidechainState, keyDelayFor: SidechainKeyDelayResolver): void {
    const { connections, readContext, isFallback } = state;
    if (isFallback() || connections.size === 0) {
        return;
    }
    const now = readContext().currentTime;
    for (const connection of connections.values()) {
        const resolved = keyDelayFor({
            sourceTrackId: connection.sourceTrackId,
            targetTrackId: connection.targetTrackId,
            targetDeviceId: connection.targetDeviceId,
        });
        glideKeyDelay(connection, resolved, now);
    }
}

function reconnectConnectionsOfTrack(connections: ConnectionMap, trackId: string, strip: TrackChannelStrip): void {
    for (const connection of connections.values()) {
        if (connection.sourceTrackId !== trackId) {
            continue;
        }
        // The key alignment line sits between the tap (`preFaderTap` or post-fader
        // `analyserNode`) and the route gain, so a rebuild re-attaches the
        // tap to the delay rather than straight to the gain.
        const sourceNode = connection.tap === 'post-fader' ? strip.analyserNode : strip.preFaderTap;
        try {
            connection.sourceNode.disconnect(connection.keyDelayNode);
        } catch {
            // A wider rebuild may already have removed the prior source edge.
        }
        sourceNode.connect(connection.keyDelayNode);
        connection.sourceNode = sourceNode;
    }
}

function forgetPendingRoutesOf(
    pendingRoutes: Map<string, SidechainRoute>,
    trackId: string,
    removedDeviceIds: ReadonlySet<string>
): void {
    for (const [key, route] of pendingRoutes) {
        const belongsToRemovedStrip =
            route.sourceTrackId === trackId ||
            route.targetTrackId === trackId ||
            removedDeviceIds.has(route.targetDeviceId);
        if (belongsToRemovedStrip) {
            pendingRoutes.delete(key);
        }
    }
}

function removeConnectionsOf(connections: ConnectionMap, trackId: string, removedDeviceIds: ReadonlySet<string>): void {
    for (const [key, connection] of connections) {
        if (connection.sourceTrackId === trackId || removedDeviceIds.has(connection.targetDeviceId)) {
            removeConnection(connections, key);
        }
    }
}

function resetEffects(connections: ConnectionMap): Array<() => void> {
    return Array.from(connections.values()).flatMap((connection) => [
        () => {
            try {
                connection.sourceNode.disconnect(connection.keyDelayNode);
            } catch {
                // The source edge may already be detached by wider teardown.
            }
        },
        () => connection.keyDelayNode.disconnect(),
        () => connection.gainNode.disconnect(),
    ]);
}

export function createSidechainRouting({
    readContext,
    isFallback,
    readTrackStrip,
    mutateRuntimeGraph,
}: SidechainRoutingPorts): SidechainRouting {
    const connections: ConnectionMap = new Map();
    const pendingRoutes = new Map<string, SidechainRoute>();
    const state: SidechainState = { connections, pendingRoutes, readContext, readTrackStrip, isFallback };

    function wireRoute(
        sourceTrackId: string,
        targetTrackId: string,
        targetDeviceId: string,
        tap: SidechainTapPoint = 'pre-fader'
    ): void {
        const key = routeKey(sourceTrackId, targetDeviceId);
        const route: SidechainRoute = { sourceTrackId, targetTrackId, targetDeviceId, tap };
        if (isFallback()) {
            pendingRoutes.set(key, route);
            return;
        }
        mutateRuntimeGraph(() => {
            const replayed = replayPendingRoutes(state);
            const applied = applyRoute(state, route);
            return replayed || applied;
        });
    }

    function unwireRoute(sourceTrackId: string, targetDeviceId: string): void {
        const key = routeKey(sourceTrackId, targetDeviceId);
        // Cancel intent before a later graph rebuild can revive the edge.
        pendingRoutes.delete(key);
        mutateRuntimeGraph(() => removeConnection(connections, key));
    }

    return {
        pendingRoutes,
        connectionCount: () => connections.size,
        listConnections: () =>
            Array.from(connections.values(), ({ sourceTrackId, targetTrackId, targetDeviceId, tap }) => ({
                sourceTrackId,
                targetTrackId,
                targetDeviceId,
                tap,
            })),
        wireRoute,
        unwireRoute,
        refreshAlignment: (keyDelayFor) => {
            state.keyDelayFor = keyDelayFor;
            refreshAlignment(state, keyDelayFor);
        },
        reconnectTrack: (trackId, strip) => {
            if (isFallback()) {
                return;
            }
            reconnectConnectionsOfTrack(connections, trackId, strip);
            for (const connection of Array.from(connections.values())) {
                if (connection.targetTrackId === trackId) {
                    applyRoute(state, {
                        sourceTrackId: connection.sourceTrackId,
                        targetTrackId: connection.targetTrackId,
                        targetDeviceId: connection.targetDeviceId,
                        tap: connection.tap,
                    });
                }
            }
            replayPendingRoutes(state, trackId);
        },
        forgetPendingRoutesOf: (trackId, removedDeviceIds) => {
            forgetPendingRoutesOf(pendingRoutes, trackId, removedDeviceIds);
        },
        removeConnectionsOf: (trackId, removedDeviceIds) => {
            removeConnectionsOf(connections, trackId, removedDeviceIds);
        },
        resetEffects: () => resetEffects(connections),
        clear: () => {
            connections.clear();
            pendingRoutes.clear();
            state.keyDelayFor = undefined;
        },
    };
}
