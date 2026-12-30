import { runAllEffects } from '#/utils/runEffects';

import { isCrumbsDevice } from './CrumbsNode';

import type { BuiltinDeviceNode } from '../models/AudioEngineState';
import type { createDeviceReadinessDiagnostics, DeviceReadinessToken } from './deviceReadinessDiagnostics';
import type { InvalidatePendingDeviceLoadInput } from './trackDeviceLoadState';
import type { PendingDeviceLoad } from './trackPendingDevicePromotion';

type Ports = {
    isDisposed: () => boolean;
    readDeviceNodes: () => BuiltinDeviceNode[];
    createGain: () => GainNode;
    readinessTokens: Map<string, DeviceReadinessToken>;
    graphReadinessTokens: Set<DeviceReadinessToken>;
    pendingLoads: Map<string, PendingDeviceLoad>;
    failedLoads: Set<string>;
    diagnostics: () => ReturnType<typeof createDeviceReadinessDiagnostics>;
    invalidate: (input: InvalidatePendingDeviceLoadInput) => void;
    disconnect: (node: BuiltinDeviceNode) => void;
    rebuild: () => void;
    addDevice: (slot: BuiltinDeviceNode, preceding: readonly string[]) => boolean;
    MutationFailure: new (
        mutation: { application: 'applied' | 'needs-reconcile'; reason: string },
        cause: unknown,
        rollbackError?: unknown
    ) => Error;
    MutationRejected: new (reason: string, cause: unknown) => Error;
};
type Context = Ports & { retired: WeakMap<BuiltinDeviceNode, symbol> };

/** Crumbs retirement must disconnect even when the carrier's disposer throws. */
function retireCrumbsCarrier(p: Context, device: BuiltinDeviceNode): void {
    runAllEffects([
        () => {
            if (device.controller?.destroy) {
                device.controller.destroy();
            } else {
                device.dispose?.();
            }
        },
        () => p.disconnect(device),
    ]);
}

function replaceSlot(
    p: Context,
    input: { device: BuiltinDeviceNode; index: number },
    token: symbol,
    effects: Array<() => void>
): boolean {
    const { device, index } = input;
    let removed = false;
    try {
        const silent = p.createGain();
        silent.gain.value = 0;
        const placeholder: BuiltinDeviceNode = {
            deviceId: device.deviceId,
            type: device.type,
            nodes: [silent],
            inputNode: silent,
            outputNode: silent,
            isGenerator: true,
            bypassed: device.bypassed,
            parameterIds: device.parameterIds,
            externalInstanceId: device.externalInstanceId,
        };
        p.readDeviceNodes()[index] = placeholder;
        p.retired.set(placeholder, token);
    } catch (error) {
        // With no safe replacement, remove the slot before disposal so a
        // later graph rebuild cannot reconnect the outgoing generator.
        p.readDeviceNodes().splice(index, 1);
        removed = true;
        effects.push(() => {
            throw error;
        });
    }
    return removed;
}

function queueRetirement(p: Context, device: BuiltinDeviceNode, effects: Array<() => void>): void {
    if (device.controller) {
        device.controller.ready = false;
    }
    if (device.crumbsControls) {
        device.crumbsControls.ready = false;
    }
    const readiness = p.readinessTokens.get(device.deviceId);
    p.readinessTokens.delete(device.deviceId);
    if (readiness) {
        p.graphReadinessTokens.delete(readiness);
        effects.push(() => p.diagnostics().removeDevice(readiness));
    }
    const pending = p.pendingLoads.get(device.deviceId);
    p.failedLoads.delete(device.deviceId);
    if (pending) {
        effects.push(() =>
            p.invalidate({
                deviceId: device.deviceId,
                expectedPendingLoad: pending,
                abortPublished: true,
            })
        );
    }
    effects.push(() => retireCrumbsCarrier(p, device));
}

/** Silence and retire only Crumbs carriers while retaining their ordered slots. */
function retire(p: Context, token: symbol): { found: boolean; changed: boolean } {
    if (p.isDisposed()) {
        return { found: false, changed: false };
    }
    let found = false;
    let changed = false;
    const effects: Array<() => void> = [];
    for (let index = 0; index < p.readDeviceNodes().length; index++) {
        const device = p.readDeviceNodes()[index];
        if (!device || !isCrumbsDevice(device.type)) {
            continue;
        }
        found = true;
        if (p.retired.has(device)) {
            p.retired.set(device, token);
            continue;
        }
        if (replaceSlot(p, { device, index }, token, effects)) {
            index--;
        }
        changed = true;
        queueRetirement(p, device, effects);
    }
    if (changed) {
        effects.push(() => p.rebuild());
    }
    try {
        runAllEffects(effects);
    } catch (error) {
        throw new p.MutationFailure(
            Object.freeze({
                application: 'needs-reconcile',
                reason: 'Crumbs retirement changed the graph before teardown failed',
            }),
            error
        );
    }
    return { found, changed };
}

function addRetiredSlot(
    p: Context,
    slot: BuiltinDeviceNode,
    token: symbol
): { slot: BuiltinDeviceNode; node: BuiltinDeviceNode } {
    const index = p.readDeviceNodes().indexOf(slot);
    if (index < 0 || p.retired.get(slot) !== token) {
        throw new Error('Retired Crumbs slot changed');
    }
    const preceding = p
        .readDeviceNodes()
        .slice(0, index)
        .map((device) => device.deviceId);
    p.readDeviceNodes().splice(index, 1);
    try {
        if (!p.addDevice(slot, preceding)) {
            throw new Error('Crumbs re-add was refused');
        }
    } catch (error) {
        if (p.readDeviceNodes().some((device) => device.deviceId === slot.deviceId)) {
            throw new p.MutationFailure(
                Object.freeze({
                    application: 'needs-reconcile',
                    reason: 'Crumbs re-add left a device in the retired slot',
                }),
                error
            );
        }
        p.readDeviceNodes().splice(index, 0, slot);
        throw error;
    }
    const node = p.readDeviceNodes().find((device) => device.deviceId === slot.deviceId);
    if (!node) {
        throw new p.MutationFailure(
            Object.freeze({ application: 'needs-reconcile', reason: 'Crumbs re-add lost its new slot' }),
            new Error('Missing new device')
        );
    }
    return { slot, node };
}

function rollback(
    p: Context,
    replaced: Array<{ slot: BuiltinDeviceNode; node: BuiltinDeviceNode }>,
    error: unknown
): void {
    const rollbackEffects: Array<() => void> = [];
    for (const { slot, node } of replaced.reverse()) {
        const index = p.readDeviceNodes().indexOf(node);
        if (index < 0) {
            rollbackEffects.push(() => {
                throw new Error('New Crumbs slot changed during compensation', { cause: error });
            });
            rollbackEffects.push(() => retireCrumbsCarrier(p, node));
            continue;
        }
        p.readDeviceNodes()[index] = slot;
        const readiness = p.readinessTokens.get(node.deviceId);
        const pending = p.pendingLoads.get(node.deviceId);
        p.readinessTokens.delete(node.deviceId);
        p.failedLoads.delete(node.deviceId);
        if (readiness) {
            p.graphReadinessTokens.delete(readiness);
            rollbackEffects.push(() => p.diagnostics().removeDevice(readiness));
        }
        if (pending) {
            rollbackEffects.push(() =>
                p.invalidate({
                    deviceId: node.deviceId,
                    expectedPendingLoad: pending,
                    abortPublished: true,
                })
            );
        }
        rollbackEffects.push(() => retireCrumbsCarrier(p, node));
    }
    rollbackEffects.push(() => p.rebuild());
    try {
        runAllEffects(rollbackEffects);
    } catch (rollbackError) {
        throw new p.MutationFailure(
            Object.freeze({ application: 'needs-reconcile', reason: 'Crumbs rehydration compensation failed' }),
            error,
            rollbackError
        );
    }
}

/** Replace only slots retired by this root, compensating the whole track on failure. */
function rehydrate(p: Context, token: symbol): string[] {
    if (p.isDisposed()) {
        return [];
    }
    const slots = p.readDeviceNodes().filter((device) => p.retired.get(device) === token);
    const replaced: Array<{ slot: BuiltinDeviceNode; node: BuiltinDeviceNode }> = [];
    try {
        for (const slot of slots) {
            replaced.push(addRetiredSlot(p, slot, token));
        }
    } catch (error) {
        rollback(p, replaced, error);
        if (error instanceof p.MutationFailure) {
            throw error;
        }
        throw new p.MutationRejected('Crumbs re-add was rolled back', error);
    }
    for (const { slot } of replaced) {
        p.retired.delete(slot);
        p.disconnect(slot);
    }
    return replaced.map(({ slot }) => slot.deviceId);
}

export function createTrackCrumbsWorkletLifecycle(ports: Ports) {
    const p: Context = { ...ports, retired: new WeakMap() };
    return {
        retire: (token: symbol) => retire(p, token),
        rehydrate: (token: symbol) => rehydrate(p, token),
        has: (token: symbol) => !p.isDisposed() && p.readDeviceNodes().some((node) => p.retired.get(node) === token),
    };
}
