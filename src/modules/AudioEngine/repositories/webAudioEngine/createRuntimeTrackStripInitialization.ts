import { isDeviceReleaseAdmitted } from '#/infra/release/deviceReleaseAdmission';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { RuntimeGraphMutationFailure, RuntimeGraphMutationRejected, type TrackNode } from '../../engine/TrackNode';
import {
    matchesRuntimeDeviceChainTopology,
    projectPersistentRuntimeDevices,
} from '../../services/matchesRuntimeDeviceChainTopology';

import { admitRuntimeGraphDelta, type RuntimeGraphAdmissionPorts } from './admitRuntimeGraphDelta';
import { needsRuntimeGraphReconciliation } from './needsRuntimeGraphReconciliation';
import { rejectRuntimeGraphDelta } from './rejectRuntimeGraphDelta';

import type {
    RetiredCrumbsInitializationResult,
    RuntimeGraphDeltaNode,
    RuntimeGraphDeltaResult,
    RuntimeGraphInitializationOutput,
    RuntimeGraphTrackStripInitializationDelta,
} from '../../models/RuntimeGraphDelta';
import type { RuntimeGraphMutation, RuntimeGraphRevision } from './createRuntimeGraphRevision';
import type { ToasterPadBinding } from './createToasterPadRouting';

export type RuntimeTrackStripInitializationPorts = RuntimeGraphAdmissionPorts &
    Readonly<{
        mutateRuntimeGraph: RuntimeGraphRevision['mutate'];
        recordRuntimeGraphMutation: RuntimeGraphRevision['recordMutation'];
        isCurrentCrumbsRetirement: (token: symbol) => boolean;
        isFallback: () => boolean;
        /** The live strip node of a track, read per call. */
        readTrackNode: (trackId: string) => TrackNode | undefined;
        /** The Toaster pad a track's strip is bound to, read per call. */
        readToasterPadBinding: (trackId: string) => ToasterPadBinding | undefined;
        /** Whether an output id names the master, the hardware output or a live track strip. */
        hasOutputDestination: (outputId: string) => boolean;
        /** Builds a private strip node that is not yet part of the live graph. */
        createTrackNode: (trackId: string) => TrackNode;
        registerTrackNode: (trackId: string, node: TrackNode) => void;
        unregisterTrackNode: (trackId: string) => void;
        setTrackOutputTransaction: (
            node: TrackNode,
            outputId: string,
            padBinding: ToasterPadBinding | undefined
        ) => RuntimeGraphMutation<void>;
    }>;

export type RuntimeTrackStripInitialization = {
    apply(delta: RuntimeGraphTrackStripInitializationDelta): RuntimeGraphDeltaResult;
    rehydrateRetiredCrumbs(
        delta: RuntimeGraphTrackStripInitializationDelta,
        token: symbol
    ): RetiredCrumbsInitializationResult;
    /** Lets a withheld device type warn again, once, in the next project. */
    forgetWithheldDeviceNotices(): void;
};

function matchesPadBinding(
    existing: ToasterPadBinding | undefined,
    expected: RuntimeGraphInitializationOutput['padBinding']
): boolean {
    if (expected) {
        return (
            existing?.toasterParentTrackId === expected.toasterParentTrackId && existing.padIndex === expected.padIndex
        );
    }
    return !existing;
}

function matchesExistingStrip(
    existing: TrackNode,
    sourcePlan: RuntimeGraphDeltaNode,
    output: RuntimeGraphInitializationOutput,
    padBinding: ToasterPadBinding | undefined
): boolean {
    return (
        matchesRuntimeDeviceChainTopology(existing.strip, sourcePlan) &&
        existing.strip.outputId === output.targetId &&
        matchesPadBinding(padBinding, output.padBinding)
    );
}

function classifyInitializationFailure(
    delta: RuntimeGraphTrackStripInitializationDelta,
    error: unknown,
    runtimeRevision: number
): RuntimeGraphDeltaResult {
    if (error instanceof RuntimeGraphMutationRejected) {
        return rejectRuntimeGraphDelta(error.rejection.reason);
    }
    const typedFailure = error instanceof RuntimeGraphMutationFailure ? error : undefined;
    if (typedFailure) {
        return needsRuntimeGraphReconciliation(
            delta,
            typedFailure.mutation.reason,
            runtimeRevision,
            typedFailure.rollbackError ? 'failed' : 'not-attempted'
        );
    }
    return rejectRuntimeGraphDelta(`Live strip initialization failed before publication: ${String(error)}`);
}

function addPlannedDevices(
    node: TrackNode,
    sourcePlan: RuntimeGraphDeltaNode,
    noticeWithheldDevice: (deviceType: string) => void,
    addedDeviceIds: string[]
): void {
    for (const device of projectPersistentRuntimeDevices(sourcePlan.devices)) {
        const added = node.addDevice(device.id, device.type, device.externalInstanceId, undefined, device.parameterIds);
        if (added) {
            addedDeviceIds.push(device.id);
        } else if (!isDeviceReleaseAdmitted(device.type)) {
            noticeWithheldDevice(device.type);
        } else {
            throw new RuntimeGraphMutationRejected(
                `Track ${node.trackId} could not construct admitted device ${device.id} (${device.type})`,
                device
            );
        }
    }
}

function rollbackAddedDevices(node: TrackNode, addedDeviceIds: readonly string[], originalError: unknown): void {
    for (const deviceId of [...addedDeviceIds].reverse()) {
        try {
            node.detachTransientDevice(deviceId);
        } catch (rollbackError) {
            throw new RuntimeGraphMutationFailure(
                Object.freeze({
                    application: 'needs-reconcile',
                    reason: `Track ${node.trackId} device ${deviceId} rollback failed after hydration error`,
                }),
                originalError,
                rollbackError
            );
        }
    }
}

function acceptedInitialization(
    delta: RuntimeGraphTrackStripInitializationDelta,
    runtimeRevision: number
): RuntimeGraphDeltaResult {
    return Object.freeze({
        acceptance: 'accepted' as const,
        application: 'applied' as const,
        correlation: delta.correlation,
        runtimeRevision,
    });
}

function admitExistingSourceStrip(
    ports: RuntimeTrackStripInitializationPorts,
    delta: RuntimeGraphTrackStripInitializationDelta,
    existing: TrackNode,
    sourcePlan: RuntimeGraphDeltaNode
): RuntimeGraphDeltaResult | undefined {
    const existingPadBinding = ports.readToasterPadBinding(sourcePlan.id);
    if (existing.strip.outputId !== undefined) {
        if (matchesExistingStrip(existing, sourcePlan, delta.output, existingPadBinding)) {
            return acceptedInitialization(delta, ports.readRevision());
        }
        return rejectRuntimeGraphDelta('Live source strip does not match the compiled initialization snapshot');
    }
    if (
        (existingPadBinding !== undefined && !matchesPadBinding(existingPadBinding, delta.output.padBinding)) ||
        (existing.strip.deviceNodes.length > 0 && !matchesRuntimeDeviceChainTopology(existing.strip, sourcePlan))
    ) {
        return rejectRuntimeGraphDelta('Live source strip does not match the compiled initialization snapshot');
    }
    return undefined;
}

function admitDestinationStrip(
    ports: RuntimeTrackStripInitializationPorts,
    delta: RuntimeGraphTrackStripInitializationDelta
): RuntimeGraphDeltaResult | undefined {
    if (!ports.hasOutputDestination(delta.output.targetId)) {
        return needsRuntimeGraphReconciliation(
            delta,
            'Live destination strip does not match the compiled initialization snapshot',
            ports.readRevision()
        );
    }
    const targetPlan = delta.nodes[1];
    if (!targetPlan) {
        return undefined;
    }
    const target = ports.readTrackNode(targetPlan.id);
    if (!target || !matchesRuntimeDeviceChainTopology(target.strip, targetPlan)) {
        return rejectRuntimeGraphDelta('Live destination strip does not match the compiled initialization snapshot');
    }
    return undefined;
}

type StripBuildInput = Readonly<{
    ports: RuntimeTrackStripInitializationPorts;
    sourcePlan: RuntimeGraphDeltaNode;
    output: RuntimeGraphInitializationOutput;
    noticeWithheldDevice: (deviceType: string) => void;
}>;

function buildStrip({ ports, sourcePlan, output, noticeWithheldDevice }: StripBuildInput): RuntimeGraphMutation<void> {
    const initializedNode = ports.createTrackNode(sourcePlan.id);
    const addedDeviceIds: string[] = [];
    try {
        addPlannedDevices(initializedNode, sourcePlan, noticeWithheldDevice, addedDeviceIds);
        ports.registerTrackNode(sourcePlan.id, initializedNode);
        ports.setTrackOutputTransaction(initializedNode, output.targetId, output.padBinding);
        return { value: undefined, changed: !ports.isFallback() };
    } catch (error) {
        ports.unregisterTrackNode(sourcePlan.id);
        initializedNode.dispose();
        throw error;
    }
}

function hydrateUnroutedStrip({
    ports,
    existing,
    sourcePlan,
    output,
    noticeWithheldDevice,
}: StripBuildInput & Readonly<{ existing: TrackNode }>): RuntimeGraphMutation<void> {
    const addedDeviceIds: string[] = [];
    try {
        if (!matchesRuntimeDeviceChainTopology(existing.strip, sourcePlan)) {
            addPlannedDevices(existing, sourcePlan, noticeWithheldDevice, addedDeviceIds);
        }
        const outputMutation = ports.setTrackOutputTransaction(existing, output.targetId, output.padBinding);
        return {
            value: undefined,
            changed: !ports.isFallback() && (addedDeviceIds.length > 0 || outputMutation.changed),
        };
    } catch (error) {
        if (error instanceof RuntimeGraphMutationFailure) {
            throw error;
        }
        if (addedDeviceIds.length > 0) {
            rollbackAddedDevices(existing, addedDeviceIds, error);
        }
        throw error;
    }
}

function retiredSourceMatches(
    ports: RuntimeTrackStripInitializationPorts,
    delta: RuntimeGraphTrackStripInitializationDelta,
    token: symbol,
    owner: { source: RuntimeGraphDeltaNode; existing: TrackNode }
): boolean {
    const { source, existing } = owner;
    return (
        ports.isCurrentCrumbsRetirement(token) &&
        ports.readTrackNode(source.id) === existing &&
        existing.hasRetiredCrumbsWorklets(token) &&
        existing.strip.outputId !== undefined &&
        matchesExistingStrip(existing, source, delta.output, ports.readToasterPadBinding(source.id))
    );
}

function retiredTargetMatches(
    ports: RuntimeTrackStripInitializationPorts,
    delta: RuntimeGraphTrackStripInitializationDelta
): boolean {
    const plan = delta.nodes[1];
    if (!plan) {
        return true;
    }
    const target = ports.readTrackNode(plan.id);
    return !target || matchesRuntimeDeviceChainTopology(target.strip, plan);
}

function discardRetired(reason: string): RetiredCrumbsInitializationResult {
    return { status: 'discarded', graph: { acceptance: 'rejected', application: 'not-applied', reason } };
}

function assertRetiredMutationReady(
    ports: RuntimeTrackStripInitializationPorts,
    delta: RuntimeGraphTrackStripInitializationDelta,
    token: symbol,
    owner: { source: RuntimeGraphDeltaNode; existing: TrackNode }
): void {
    if (!retiredSourceMatches(ports, delta, token, owner) || !retiredTargetMatches(ports, delta)) {
        throw new RuntimeGraphMutationRejected(
            'Live source strip changed before Crumbs rehydration',
            new Error('stale strip')
        );
    }
    const refusal = admitRuntimeGraphDelta(ports, delta.correlation, delta.nodes, 'initialization');
    const destination = admitDestinationStrip(ports, delta);
    if (refusal?.application === 'applied' || destination?.application === 'applied') {
        throw new Error('Unexpected applied admission result');
    }
    if (refusal || destination) {
        throw new RuntimeGraphMutationRejected(
            'Live admission changed before Crumbs rehydration',
            new Error('admission changed')
        );
    }
    if (!retiredSourceMatches(ports, delta, token, owner) || !retiredTargetMatches(ports, delta)) {
        throw new RuntimeGraphMutationRejected(
            'Live ownership changed during Crumbs admission',
            new Error('stale owner')
        );
    }
}

function applyRetiredCrumbs(
    ports: RuntimeTrackStripInitializationPorts,
    delta: RuntimeGraphTrackStripInitializationDelta,
    token: symbol,
    owner: { source: RuntimeGraphDeltaNode; existing: TrackNode }
): RetiredCrumbsInitializationResult {
    const { source, existing } = owner;
    try {
        const result = ports.mutateRuntimeGraph(() => {
            assertRetiredMutationReady(ports, delta, token, { source, existing });
            const deviceIds = existing.rehydrateRetiredCrumbsWorklets(token);
            if (deviceIds.length === 0) {
                throw new RuntimeGraphMutationRejected(
                    'No retired Crumbs slot matches this token',
                    new Error('stale token')
                );
            }
            return { value: deviceIds, changed: true };
        });
        if (!ports.isCurrentCrumbsRetirement(token)) {
            return {
                status: 'discarded',
                graph: {
                    acceptance: 'accepted',
                    application: 'needs-reconcile',
                    compensation: 'not-attempted',
                    correlation: delta.correlation,
                    runtimeRevision: result.runtimeRevision,
                    reason: 'Crumbs root changed during rehydration',
                },
            };
        }
        return {
            status: 'rehydrated',
            graph: {
                acceptance: 'accepted',
                application: 'applied',
                correlation: delta.correlation,
                runtimeRevision: result.runtimeRevision,
            },
            deviceIds: result.value,
        };
    } catch (error) {
        if (error instanceof RuntimeGraphMutationFailure) {
            ports.recordRuntimeGraphMutation(error.mutation);
        }
        const graph = classifyInitializationFailure(delta, error, ports.readRevision());
        if (graph.application === 'applied') {
            return discardRetired('Unexpected applied failure result');
        }
        if (
            error instanceof RuntimeGraphMutationRejected &&
            retiredSourceMatches(ports, delta, token, { source, existing }) &&
            retiredTargetMatches(ports, delta)
        ) {
            return { status: 'retry', graph };
        }
        return { status: 'discarded', graph };
    }
}

function rehydrateRetiredCrumbs(
    ports: RuntimeTrackStripInitializationPorts,
    delta: RuntimeGraphTrackStripInitializationDelta,
    token: symbol
): RetiredCrumbsInitializationResult {
    const source = delta.nodes[0];
    const existing = source && ports.readTrackNode(source.id);
    if (!source || !existing || !retiredSourceMatches(ports, delta, token, { source, existing })) {
        return discardRetired('Retired Crumbs source is no longer current');
    }
    if (!retiredTargetMatches(ports, delta)) {
        return discardRetired('Retired Crumbs destination topology changed');
    }
    const refusal = admitRuntimeGraphDelta(ports, delta.correlation, delta.nodes, 'initialization');
    if (refusal) {
        if (refusal.application === 'applied') {
            return discardRetired('Unexpected applied admission result');
        }
        return { status: 'retry', graph: refusal };
    }
    const destination = admitDestinationStrip(ports, delta);
    if (destination) {
        if (destination.application === 'applied') {
            return discardRetired('Unexpected applied destination result');
        }
        return { status: 'retry', graph: destination };
    }
    return applyRetiredCrumbs(ports, delta, token, { source, existing });
}

/**
 * Creates a missing strip from one compiled project snapshot. The source is
 * kept private until its full ordered chain and output route are valid, so a
 * malformed or stale projection cannot publish a partially-built strip.
 */
export function createRuntimeTrackStripInitialization(
    ports: RuntimeTrackStripInitializationPorts
): RuntimeTrackStripInitialization {
    const withheldDeviceNotices = new Set<string>();

    function noticeWithheldDevice(deviceType: string): void {
        if (withheldDeviceNotices.has(deviceType)) {
            return;
        }
        withheldDeviceNotices.add(deviceType);
        notifyUser(
            `"${deviceType}" is withheld from this build. Its project data is preserved, but it will remain silent.`,
            'warning'
        );
    }

    function apply(delta: RuntimeGraphTrackStripInitializationDelta): RuntimeGraphDeltaResult {
        const refusal = admitRuntimeGraphDelta(ports, delta.correlation, delta.nodes, 'initialization');
        if (refusal) {
            return refusal;
        }

        const sourcePlan = delta.nodes[0];
        if (!sourcePlan) {
            return rejectRuntimeGraphDelta('Compiled runtime graph initialization has no source strip');
        }
        const existing = ports.readTrackNode(sourcePlan.id);
        if (existing) {
            const sourceOutcome = admitExistingSourceStrip(ports, delta, existing, sourcePlan);
            if (sourceOutcome) {
                return sourceOutcome;
            }
        }
        const destinationOutcome = admitDestinationStrip(ports, delta);
        if (destinationOutcome) {
            return destinationOutcome;
        }

        try {
            const initialization = ports.mutateRuntimeGraph(() => {
                if (existing) {
                    return hydrateUnroutedStrip({
                        ports,
                        existing,
                        sourcePlan,
                        output: delta.output,
                        noticeWithheldDevice,
                    });
                }
                return buildStrip({
                    ports,
                    sourcePlan,
                    output: delta.output,
                    noticeWithheldDevice,
                });
            });
            return acceptedInitialization(delta, initialization.runtimeRevision);
        } catch (error) {
            return classifyInitializationFailure(delta, error, ports.readRevision());
        }
    }

    return {
        apply,
        rehydrateRetiredCrumbs: (delta, token) => rehydrateRetiredCrumbs(ports, delta, token),
        forgetWithheldDeviceNotices: () => withheldDeviceNotices.clear(),
    };
}
