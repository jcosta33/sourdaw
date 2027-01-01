import { beforeEach, describe, expect, it, vi } from 'vitest';

import { notifyUser } from '#/utils/Notification/notifyUser';

import { RuntimeGraphMutationFailure, RuntimeGraphMutationRejected, type TrackNode } from '../../../engine/TrackNode';
import { createRuntimeGraphRevision } from '../createRuntimeGraphRevision';
import {
    createRuntimeTrackStripInitialization,
    type RuntimeTrackStripInitializationPorts,
} from '../createRuntimeTrackStripInitialization';

import type {
    RuntimeGraphDeltaDevice,
    RuntimeGraphInitializationOutput,
    RuntimeGraphTrackStripInitializationDelta,
} from '../../../models/RuntimeGraphDelta';
import type { ToasterPadBinding } from '../createToasterPadRouting';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('#/infra/release/deviceReleaseAdmission', () => ({
    isDeviceReleaseAdmitted: (deviceType: string) => deviceType !== 'withheld-device',
}));

const EQ: RuntimeGraphDeltaDevice = { id: 'eq-1', type: 'equalizer', parameterIds: ['gain'] };
const COMP: RuntimeGraphDeltaDevice = { id: 'comp-1', type: 'compressor', parameterIds: ['threshold'] };

function createFakeTrackNode(trackId: string, devices: readonly RuntimeGraphDeltaDevice[] = [], outputId?: string) {
    const strip = {
        trackId,
        outputId,
        deviceNodes: devices.map((device) => ({
            deviceId: device.id,
            type: device.type,
            parameterIds: device.parameterIds,
        })),
    };
    return {
        trackId,
        strip,
        addDevice: vi.fn(
            (
                id: string,
                type: string,
                _externalInstanceId?: string,
                _preceding?: readonly string[],
                parameterIds: readonly string[] = []
            ) => {
                if (type === 'withheld-device') {
                    return false;
                }
                strip.deviceNodes.push({
                    deviceId: id,
                    type,
                    parameterIds: [...parameterIds],
                });
                return true;
            }
        ),
        detachTransientDevice: vi.fn((deviceId: string) => {
            const index = strip.deviceNodes.findIndex((device) => device.deviceId === deviceId);
            if (index === -1) {
                return false;
            }
            strip.deviceNodes.splice(index, 1);
            return true;
        }),
        dispose: vi.fn(),
    };
}

type FakeTrackNode = ReturnType<typeof createFakeTrackNode>;

function createDelta(
    devices: readonly RuntimeGraphDeltaDevice[],
    output: Partial<RuntimeGraphInitializationOutput> = {},
    appRevision = 0
): RuntimeGraphTrackStripInitializationDelta {
    return {
        schemaVersion: 1,
        command: 'initialize-track-strip',
        correlation: { appRevision, projectRevision: 'p-1' },
        nodes: [{ id: 'track-1', kind: 'audio', devices }],
        output: { kind: 'output', sourceId: 'track-1', targetId: 'master', ...output },
        parameters: [],
    };
}

function createFixture(initialNodes: FakeTrackNode[] = [], padBindings = new Map<string, ToasterPadBinding>()) {
    const revision = createRuntimeGraphRevision();
    const nodes = new Map<string, FakeTrackNode>(initialNodes.map((node) => [node.trackId, node]));
    const calls: string[] = [];
    let fallback = false;
    const created: FakeTrackNode[] = [];
    const setTrackOutputTransaction = vi.fn(
        (node: TrackNode, outputId: string, padBinding: ToasterPadBinding | undefined) => {
            calls.push(`output:${node.trackId}->${outputId}`);
            node.strip.outputId = outputId;
            if (padBinding) {
                padBindings.set(node.trackId, padBinding);
            } else {
                padBindings.delete(node.trackId);
            }
            return { value: undefined, changed: true };
        }
    );
    const ports: RuntimeTrackStripInitializationPorts = {
        readRevision: revision.current,
        readProjectRevisionValidator: revision.projectRevisionValidator,
        readTopologyValidator: revision.topologyValidator,
        mutateRuntimeGraph: revision.mutate,
        recordRuntimeGraphMutation: revision.recordMutation,
        isCurrentCrumbsRetirement: () => true,
        isFallback: () => fallback,
        readTrackNode: (trackId) => nodes.get(trackId) as unknown as TrackNode | undefined,
        readToasterPadBinding: (trackId) => padBindings.get(trackId),
        hasOutputDestination: (outputId) => outputId === 'master' || outputId === 'hw_out' || nodes.has(outputId),
        createTrackNode: vi.fn((trackId: string) => {
            calls.push(`create:${trackId}`);
            const node = createFakeTrackNode(trackId);
            node.dispose.mockImplementation(() => calls.push(`dispose:${trackId}`));
            created.push(node);
            return node as unknown as TrackNode;
        }),
        registerTrackNode: (trackId, node) => {
            calls.push(`register:${trackId}`);
            nodes.set(trackId, node as unknown as FakeTrackNode);
        },
        unregisterTrackNode: (trackId) => {
            calls.push(`unregister:${trackId}`);
            nodes.delete(trackId);
        },
        setTrackOutputTransaction,
    };
    return {
        initialization: createRuntimeTrackStripInitialization(ports),
        revision,
        nodes,
        calls,
        created,
        ports,
        setTrackOutputTransaction,
        enterFallback: () => {
            fallback = true;
        },
    };
}

describe('createRuntimeTrackStripInitialization', () => {
    beforeEach(() => {
        vi.mocked(notifyUser).mockClear();
    });

    it('builds the strip privately, then registers and routes it, publishing one generation', () => {
        const { initialization, revision, calls, created } = createFixture();
        const delta = createDelta([EQ], { padBinding: { toasterParentTrackId: 'toaster', padIndex: 2 } });

        const result = initialization.apply(delta);

        expect(calls).toEqual(['create:track-1', 'register:track-1', 'output:track-1->master']);
        expect(created[0]?.addDevice).toHaveBeenCalledExactlyOnceWith('eq-1', 'equalizer', undefined, undefined, [
            'gain',
        ]);
        expect(result).toEqual({
            acceptance: 'accepted',
            application: 'applied',
            correlation: delta.correlation,
            runtimeRevision: 1,
        });
        expect(revision.current()).toBe(1);
    });

    it('publishes no generation for a strip built in fallback mode', () => {
        const { initialization, revision, enterFallback } = createFixture();
        enterFallback();

        expect(initialization.apply(createDelta([]))).toMatchObject({ application: 'applied', runtimeRevision: 0 });
        expect(revision.current()).toBe(0);
    });

    it('accepts an existing strip that already matches without building anything', () => {
        const existing = createFakeTrackNode('track-1', [EQ], 'master');
        const { initialization, revision, ports } = createFixture([existing]);
        revision.mutate(() => ({ value: undefined, changed: true }));

        const result = initialization.apply(createDelta([EQ], {}, 1));

        expect(result).toMatchObject({ application: 'applied', runtimeRevision: 1 });
        expect(ports.createTrackNode).not.toHaveBeenCalled();
        expect(revision.current()).toBe(1);
    });

    it('rejects an existing strip whose pad binding differs from the snapshot', () => {
        const existing = createFakeTrackNode('track-1', [EQ], 'master');
        const { initialization } = createFixture(
            [existing],
            new Map([['track-1', { toasterParentTrackId: 'toaster', padIndex: 1 }]])
        );

        expect(initialization.apply(createDelta([EQ]))).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'Live source strip does not match the compiled initialization snapshot',
        });
    });

    it('rejects an existing strip routed to another output than the snapshot, building nothing', () => {
        const existing = createFakeTrackNode('track-1', [EQ], 'bus-1');
        const { initialization, revision, ports } = createFixture([existing]);

        expect(initialization.apply(createDelta([EQ]))).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'Live source strip does not match the compiled initialization snapshot',
        });
        expect(ports.createTrackNode).not.toHaveBeenCalled();
        expect(revision.current()).toBe(0);
    });

    it('refuses a stale project revision before any strip is read or built', () => {
        const { initialization, revision, ports } = createFixture();
        revision.setProjectRevisionValidator(() => false);

        expect(initialization.apply(createDelta([EQ]))).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'Runtime graph initialization is stale for the current project revision',
        });
        expect(ports.createTrackNode).not.toHaveBeenCalled();
    });

    it('asks for reconciliation when the output destination strip is missing, building nothing', () => {
        const { initialization, ports } = createFixture();
        const delta = createDelta([], { targetId: 'bus-1' });

        expect(initialization.apply(delta)).toEqual({
            acceptance: 'accepted',
            application: 'needs-reconcile',
            compensation: 'not-attempted',
            correlation: delta.correlation,
            reason: 'Live destination strip does not match the compiled initialization snapshot',
            runtimeRevision: 0,
        });
        expect(ports.createTrackNode).not.toHaveBeenCalled();
    });

    it('unregisters then disposes the private strip and rejects when routing is restored after a failure', () => {
        const { initialization, revision, calls, setTrackOutputTransaction } = createFixture();
        setTrackOutputTransaction.mockImplementation(() => {
            throw new RuntimeGraphMutationRejected('output restored', new Error('pad busy'));
        });

        const result = initialization.apply(createDelta([]));

        expect(calls).toEqual(['create:track-1', 'register:track-1', 'unregister:track-1', 'dispose:track-1']);
        expect(result).toEqual({ acceptance: 'rejected', application: 'not-applied', reason: 'output restored' });
        expect(revision.current()).toBe(0);
    });

    it('asks for reconciliation at the unchanged revision when routing restoration failed', () => {
        const { initialization, revision, setTrackOutputTransaction } = createFixture();
        setTrackOutputTransaction.mockImplementation(() => {
            throw new RuntimeGraphMutationFailure(
                { application: 'needs-reconcile', reason: 'pad half bound' },
                new Error('pad busy'),
                new Error('restore failed')
            );
        });

        expect(initialization.apply(createDelta([]))).toMatchObject({
            application: 'needs-reconcile',
            compensation: 'failed',
            reason: 'pad half bound',
            runtimeRevision: 0,
        });
        expect(revision.current()).toBe(0);
    });

    it('rejects a strip that cannot be created before publication', () => {
        const { initialization, ports, calls } = createFixture();
        vi.mocked(ports.createTrackNode).mockImplementation(() => {
            throw new Error('Audio engine has been disposed.');
        });

        expect(initialization.apply(createDelta([]))).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'Live strip initialization failed before publication: Error: Audio engine has been disposed.',
        });
        expect(calls).toEqual([]);
    });

    it('routes the initialized strip with the delta pad binding', () => {
        const { initialization, setTrackOutputTransaction, created } = createFixture();
        const padBinding = { toasterParentTrackId: 'toaster', padIndex: 2 };

        initialization.apply(createDelta([], { padBinding }));

        expect(setTrackOutputTransaction).toHaveBeenCalledExactlyOnceWith(created[0], 'master', padBinding);
    });

    it('rejects, building nothing, when a live destination strip does not match its compiled snapshot', () => {
        const destination = createFakeTrackNode('bus-1', [], undefined);
        const { initialization, ports } = createFixture([destination]);
        const delta: RuntimeGraphTrackStripInitializationDelta = {
            ...createDelta([], { targetId: 'bus-1' }),
            nodes: [
                { id: 'track-1', kind: 'audio', devices: [] },
                { id: 'bus-1', kind: 'audio', devices: [EQ] },
            ],
        };

        expect(initialization.apply(delta)).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'Live destination strip does not match the compiled initialization snapshot',
        });
        expect(ports.createTrackNode).not.toHaveBeenCalled();
    });

    it('unregisters and disposes the private strip when adding a device throws before publication', () => {
        const { initialization, ports, revision, calls, nodes } = createFixture();
        vi.mocked(ports.createTrackNode).mockImplementation((trackId: string) => {
            calls.push(`create:${trackId}`);
            const node = createFakeTrackNode(trackId);
            node.addDevice.mockImplementation(() => {
                throw new Error('device load exploded');
            });
            node.dispose.mockImplementation(() => calls.push(`dispose:${trackId}`));
            return node as unknown as TrackNode;
        });

        expect(initialization.apply(createDelta([EQ]))).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'Live strip initialization failed before publication: Error: device load exploded',
        });
        expect(calls).toEqual(['create:track-1', 'unregister:track-1', 'dispose:track-1']);
        expect(nodes.has('track-1')).toBe(false);
        expect(revision.current()).toBe(0);
    });

    it('does not match a snapshot that expects no pad binding against a strip that has one', () => {
        const existing = createFakeTrackNode('track-1', [], 'master');
        const { initialization } = createFixture(
            [existing],
            new Map([['track-1', { toasterParentTrackId: 'toaster', padIndex: 0 }]])
        );

        expect(initialization.apply(createDelta([]))).toMatchObject({
            acceptance: 'rejected',
            application: 'not-applied',
        });
    });

    it('warns once per withheld device type until the notices are forgotten', () => {
        const withheld: RuntimeGraphDeltaDevice = { id: 'w-1', type: 'withheld-device', parameterIds: [] };
        const { initialization, nodes } = createFixture();

        initialization.apply(createDelta([withheld]));
        nodes.clear();
        initialization.apply(createDelta([withheld], {}, 1));
        expect(notifyUser).toHaveBeenCalledOnce();

        initialization.forgetWithheldDeviceNotices();
        nodes.clear();
        initialization.apply(createDelta([withheld], {}, 2));
        expect(notifyUser).toHaveBeenCalledTimes(2);
        expect(notifyUser).toHaveBeenLastCalledWith(
            '"withheld-device" is withheld from this build. Its project data is preserved, but it will remain silent.',
            'warning'
        );
    });

    it.each(['master', 'hw_out'] as const)(
        'adopts an unrouted lazy strip with matching empty devices, binds %s, and is idempotent on replay',
        (targetId) => {
            const existing = createFakeTrackNode('track-1', [], undefined);
            const { initialization, revision, ports, setTrackOutputTransaction } = createFixture([existing]);

            const firstDelta = createDelta([], { targetId }, 0);
            expect(initialization.apply(firstDelta)).toEqual({
                acceptance: 'accepted',
                application: 'applied',
                correlation: firstDelta.correlation,
                runtimeRevision: 1,
            });
            expect(ports.createTrackNode).not.toHaveBeenCalled();
            expect(existing.addDevice).not.toHaveBeenCalled();
            expect(setTrackOutputTransaction).toHaveBeenCalledExactlyOnceWith(existing, targetId, undefined);
            expect(existing.strip.outputId).toBe(targetId);
            expect(revision.current()).toBe(1);

            const replayDelta = createDelta([], { targetId }, 1);
            expect(initialization.apply(replayDelta)).toEqual({
                acceptance: 'accepted',
                application: 'applied',
                correlation: replayDelta.correlation,
                runtimeRevision: 1,
            });
            expect(setTrackOutputTransaction).toHaveBeenCalledOnce();
            expect(revision.current()).toBe(1);
        }
    );

    it('adopts an unrouted lazy strip with matching non-empty devices without re-adding devices', () => {
        const existing = createFakeTrackNode('track-1', [EQ], undefined);
        const { initialization, revision, ports, setTrackOutputTransaction } = createFixture([existing]);

        const firstDelta = createDelta([EQ], { targetId: 'hw_out' }, 0);
        expect(initialization.apply(firstDelta)).toEqual({
            acceptance: 'accepted',
            application: 'applied',
            correlation: firstDelta.correlation,
            runtimeRevision: 1,
        });
        expect(ports.createTrackNode).not.toHaveBeenCalled();
        expect(existing.addDevice).not.toHaveBeenCalled();
        expect(setTrackOutputTransaction).toHaveBeenCalledExactlyOnceWith(existing, 'hw_out', undefined);
        expect(existing.strip.outputId).toBe('hw_out');
        expect(revision.current()).toBe(1);

        const replayDelta = createDelta([EQ], { targetId: 'hw_out' }, 1);
        expect(initialization.apply(replayDelta)).toMatchObject({ application: 'applied', runtimeRevision: 1 });
        expect(setTrackOutputTransaction).toHaveBeenCalledOnce();
    });

    it('hydrates an unrouted empty lazy strip with planned devices, bus output, and pad binding when destination matches', () => {
        const existing = createFakeTrackNode('track-1', [], undefined);
        const bus = createFakeTrackNode('bus-1', [EQ], 'master');
        const padBindings = new Map<string, ToasterPadBinding>();
        const { initialization, revision, ports, setTrackOutputTransaction } = createFixture(
            [existing, bus],
            padBindings
        );
        const padBinding = { toasterParentTrackId: 'toaster', padIndex: 2 };
        const delta: RuntimeGraphTrackStripInitializationDelta = {
            ...createDelta([EQ], { targetId: 'bus-1', padBinding }),
            nodes: [
                { id: 'track-1', kind: 'audio', devices: [EQ] },
                { id: 'bus-1', kind: 'bus', devices: [EQ] },
            ],
        };

        expect(initialization.apply(delta)).toEqual({
            acceptance: 'accepted',
            application: 'applied',
            correlation: delta.correlation,
            runtimeRevision: 1,
        });
        expect(ports.createTrackNode).not.toHaveBeenCalled();
        expect(existing.addDevice).toHaveBeenCalledExactlyOnceWith('eq-1', 'equalizer', undefined, undefined, ['gain']);
        expect(setTrackOutputTransaction).toHaveBeenCalledExactlyOnceWith(existing, 'bus-1', padBinding);
        expect(existing.strip.outputId).toBe('bus-1');
        expect(existing.strip.deviceNodes.map((device) => device.deviceId)).toEqual(['eq-1']);
        expect(padBindings.get('track-1')).toEqual(padBinding);
        expect(revision.current()).toBe(1);
    });

    it('asks for reconciliation without mutating an unrouted lazy strip when destination strip is missing', () => {
        const existing = createFakeTrackNode('track-1', [], undefined);
        const { initialization, revision, setTrackOutputTransaction } = createFixture([existing]);
        const delta = createDelta([EQ], { targetId: 'bus-1' });

        expect(initialization.apply(delta)).toEqual({
            acceptance: 'accepted',
            application: 'needs-reconcile',
            compensation: 'not-attempted',
            correlation: delta.correlation,
            reason: 'Live destination strip does not match the compiled initialization snapshot',
            runtimeRevision: 0,
        });
        expect(existing.addDevice).not.toHaveBeenCalled();
        expect(setTrackOutputTransaction).not.toHaveBeenCalled();
        expect(existing.strip.outputId).toBeUndefined();
        expect(existing.strip.deviceNodes).toEqual([]);
        expect(existing.dispose).not.toHaveBeenCalled();
        expect(revision.current()).toBe(0);
    });

    it('rejects without mutating an unrouted lazy strip when destination strip does not match its snapshot', () => {
        const existing = createFakeTrackNode('track-1', [], undefined);
        const bus = createFakeTrackNode('bus-1', [], 'master');
        const { initialization, revision, setTrackOutputTransaction } = createFixture([existing, bus]);
        const delta: RuntimeGraphTrackStripInitializationDelta = {
            ...createDelta([EQ], { targetId: 'bus-1' }),
            nodes: [
                { id: 'track-1', kind: 'audio', devices: [EQ] },
                { id: 'bus-1', kind: 'bus', devices: [EQ] },
            ],
        };

        expect(initialization.apply(delta)).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'Live destination strip does not match the compiled initialization snapshot',
        });
        expect(existing.addDevice).not.toHaveBeenCalled();
        expect(setTrackOutputTransaction).not.toHaveBeenCalled();
        expect(existing.strip.outputId).toBeUndefined();
        expect(existing.strip.deviceNodes).toEqual([]);
        expect(revision.current()).toBe(0);
    });

    it('rejects an unrouted lazy strip whose non-empty devices diverge from the snapshot without mutating or disposing it', () => {
        const existing = createFakeTrackNode('track-1', [COMP], undefined);
        const { initialization, revision, nodes, setTrackOutputTransaction } = createFixture([existing]);

        expect(initialization.apply(createDelta([EQ]))).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'Live source strip does not match the compiled initialization snapshot',
        });
        expect(existing.addDevice).not.toHaveBeenCalled();
        expect(existing.detachTransientDevice).not.toHaveBeenCalled();
        expect(existing.dispose).not.toHaveBeenCalled();
        expect(setTrackOutputTransaction).not.toHaveBeenCalled();
        expect(existing.strip.deviceNodes.map((device) => device.deviceId)).toEqual(['comp-1']);
        expect(existing.strip.outputId).toBeUndefined();
        expect(nodes.has('track-1')).toBe(true);
        expect(revision.current()).toBe(0);
    });

    it('rejects an unrouted lazy strip whose existing pad binding diverges from the snapshot without mutating or disposing it', () => {
        const existing = createFakeTrackNode('track-1', [], undefined);
        const padBindings = new Map([['track-1', { toasterParentTrackId: 'toaster', padIndex: 1 }]]);
        const { initialization, revision, nodes, setTrackOutputTransaction } = createFixture([existing], padBindings);

        expect(
            initialization.apply(createDelta([EQ], { padBinding: { toasterParentTrackId: 'toaster', padIndex: 2 } }))
        ).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'Live source strip does not match the compiled initialization snapshot',
        });
        expect(existing.addDevice).not.toHaveBeenCalled();
        expect(existing.dispose).not.toHaveBeenCalled();
        expect(setTrackOutputTransaction).not.toHaveBeenCalled();
        expect(existing.strip.outputId).toBeUndefined();
        expect(padBindings.get('track-1')).toEqual({ toasterParentTrackId: 'toaster', padIndex: 1 });
        expect(nodes.has('track-1')).toBe(true);
        expect(revision.current()).toBe(0);
    });

    it('preserves strict rejection when an already-routed empty strip does not match snapshot devices', () => {
        const existing = createFakeTrackNode('track-1', [], 'master');
        const { initialization, revision, setTrackOutputTransaction } = createFixture([existing]);

        expect(initialization.apply(createDelta([EQ]))).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'Live source strip does not match the compiled initialization snapshot',
        });
        expect(existing.addDevice).not.toHaveBeenCalled();
        expect(setTrackOutputTransaction).not.toHaveBeenCalled();
        expect(revision.current()).toBe(0);
    });

    it('rolls back only newly added devices via detachTransientDevice when a second addDevice throws', () => {
        const existing = createFakeTrackNode('track-1', [], undefined);
        const defaultAddDevice = existing.addDevice.getMockImplementation()!;
        existing.addDevice.mockImplementation((id, type, externalInstanceId, preceding, parameterIds) => {
            if (id === 'comp-1') {
                throw new Error('second device exploded');
            }
            return defaultAddDevice(id, type, externalInstanceId, preceding, parameterIds);
        });
        const { initialization, revision, calls, nodes } = createFixture([existing]);

        expect(initialization.apply(createDelta([EQ, COMP]))).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'Live strip initialization failed before publication: Error: second device exploded',
        });
        expect(existing.detachTransientDevice).toHaveBeenCalledExactlyOnceWith('eq-1');
        expect(existing.dispose).not.toHaveBeenCalled();
        expect(calls).toEqual([]);
        expect(nodes.has('track-1')).toBe(true);
        expect(existing.strip.deviceNodes).toEqual([]);
        expect(existing.strip.outputId).toBeUndefined();
        expect(revision.current()).toBe(0);
    });

    it('rolls back newly added admitted devices in reverse order when output routing rejects', () => {
        const existing = createFakeTrackNode('track-1', [], undefined);
        const withheld: RuntimeGraphDeltaDevice = { id: 'w-1', type: 'withheld-device', parameterIds: [] };
        const { initialization, revision, calls, nodes, setTrackOutputTransaction } = createFixture([existing]);
        setTrackOutputTransaction.mockImplementation(() => {
            throw new RuntimeGraphMutationRejected('output restored', new Error('pad busy'));
        });

        expect(initialization.apply(createDelta([EQ, withheld, COMP]))).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'output restored',
        });
        expect(existing.detachTransientDevice.mock.calls).toEqual([['comp-1'], ['eq-1']]);
        expect(existing.dispose).not.toHaveBeenCalled();
        expect(calls).toEqual([]);
        expect(nodes.has('track-1')).toBe(true);
        expect(existing.strip.deviceNodes).toEqual([]);
        expect(existing.strip.outputId).toBeUndefined();
        expect(revision.current()).toBe(0);
    });

    it('asks for reconciliation with failed compensation when detachTransientDevice throws during rollback', () => {
        const existing = createFakeTrackNode('track-1', [], undefined);
        existing.detachTransientDevice.mockImplementationOnce(() => {
            throw new Error('detach failed');
        });
        const { initialization, revision, calls, nodes, setTrackOutputTransaction } = createFixture([existing]);
        setTrackOutputTransaction.mockImplementation(() => {
            throw new RuntimeGraphMutationRejected('output restored', new Error('pad busy'));
        });

        expect(initialization.apply(createDelta([EQ, COMP]))).toMatchObject({
            acceptance: 'accepted',
            application: 'needs-reconcile',
            compensation: 'failed',
            runtimeRevision: 0,
        });
        expect(existing.dispose).not.toHaveBeenCalled();
        expect(calls).toEqual([]);
        expect(nodes.has('track-1')).toBe(true);
        expect(revision.current()).toBe(0);
    });

    it('asks for reconciliation with failed compensation when output routing throws RuntimeGraphMutationFailure while hydrating', () => {
        const existing = createFakeTrackNode('track-1', [], undefined);
        const { initialization, revision, calls, nodes, setTrackOutputTransaction } = createFixture([existing]);
        setTrackOutputTransaction.mockImplementation(() => {
            throw new RuntimeGraphMutationFailure(
                { application: 'needs-reconcile', reason: 'pad half bound' },
                new Error('pad busy'),
                new Error('restore failed')
            );
        });

        expect(initialization.apply(createDelta([EQ]))).toMatchObject({
            acceptance: 'accepted',
            application: 'needs-reconcile',
            compensation: 'failed',
            reason: 'pad half bound',
            runtimeRevision: 0,
        });
        expect(existing.detachTransientDevice).not.toHaveBeenCalled();
        expect(existing.dispose).not.toHaveBeenCalled();
        expect(calls).toEqual([]);
        expect(nodes.has('track-1')).toBe(true);
        expect(revision.current()).toBe(0);
    });

    it('publishes no revision in fallback mode when hydrating an unrouted lazy strip', () => {
        const existing = createFakeTrackNode('track-1', [], undefined);
        const { initialization, revision, enterFallback, setTrackOutputTransaction } = createFixture([existing]);
        enterFallback();

        expect(initialization.apply(createDelta([EQ]))).toMatchObject({
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 0,
        });
        expect(existing.addDevice).toHaveBeenCalledExactlyOnceWith('eq-1', 'equalizer', undefined, undefined, ['gain']);
        expect(setTrackOutputTransaction).toHaveBeenCalledExactlyOnceWith(existing, 'master', undefined);
        expect(existing.strip.outputId).toBe('master');
        expect(revision.current()).toBe(0);
    });

    it('rejects and disposes the private strip when addDevice returns false for an admitted device during fresh build', () => {
        const { initialization, ports, revision, calls, nodes } = createFixture();
        const createdNodes: FakeTrackNode[] = [];
        vi.mocked(ports.createTrackNode).mockImplementation((trackId: string) => {
            calls.push(`create:${trackId}`);
            const node = createFakeTrackNode(trackId);
            const defaultAddDevice = node.addDevice.getMockImplementation()!;
            node.addDevice.mockImplementation((id, type, externalInstanceId, preceding, parameterIds) => {
                if (id === 'comp-1') {
                    return false;
                }
                return defaultAddDevice(id, type, externalInstanceId, preceding, parameterIds);
            });
            node.dispose.mockImplementation(() => calls.push(`dispose:${trackId}`));
            createdNodes.push(node);
            return node as unknown as TrackNode;
        });

        const result = initialization.apply(createDelta([EQ, COMP]));

        expect(result).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'Track track-1 could not construct admitted device comp-1 (compressor)',
        });
        expect(calls).toEqual(['create:track-1', 'unregister:track-1', 'dispose:track-1']);
        expect(nodes.has('track-1')).toBe(false);
        expect(createdNodes[0]?.dispose).toHaveBeenCalledOnce();
        expect(revision.current()).toBe(0);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('rolls back earlier admitted devices and rejects when addDevice returns false for an admitted device during unrouted strip hydration', () => {
        const existing = createFakeTrackNode('track-1', [], undefined);
        const defaultAddDevice = existing.addDevice.getMockImplementation()!;
        existing.addDevice.mockImplementation((id, type, externalInstanceId, preceding, parameterIds) => {
            if (id === 'comp-1') {
                return false;
            }
            return defaultAddDevice(id, type, externalInstanceId, preceding, parameterIds);
        });
        const { initialization, revision, calls, nodes } = createFixture([existing]);

        const result = initialization.apply(createDelta([EQ, COMP]));

        expect(result).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'Track track-1 could not construct admitted device comp-1 (compressor)',
        });
        expect(existing.detachTransientDevice).toHaveBeenCalledExactlyOnceWith('eq-1');
        expect(existing.dispose).not.toHaveBeenCalled();
        expect(calls).toEqual([]);
        expect(nodes.has('track-1')).toBe(true);
        expect(existing.strip.deviceNodes).toEqual([]);
        expect(existing.strip.outputId).toBeUndefined();
        expect(revision.current()).toBe(0);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('escalates to needs-reconcile with failed compensation when rollback throws after an admitted device returns false', () => {
        const existing = createFakeTrackNode('track-1', [], undefined);
        const defaultAddDevice = existing.addDevice.getMockImplementation()!;
        existing.addDevice.mockImplementation((id, type, externalInstanceId, preceding, parameterIds) => {
            if (id === 'comp-1') {
                return false;
            }
            return defaultAddDevice(id, type, externalInstanceId, preceding, parameterIds);
        });
        existing.detachTransientDevice.mockImplementationOnce(() => {
            throw new Error('detach failed');
        });
        const { initialization, revision, nodes } = createFixture([existing]);

        expect(initialization.apply(createDelta([EQ, COMP]))).toMatchObject({
            acceptance: 'accepted',
            application: 'needs-reconcile',
            compensation: 'failed',
            runtimeRevision: 0,
        });
        expect(nodes.has('track-1')).toBe(true);
        expect(revision.current()).toBe(0);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('skips scheduler instruments without calling addDevice and applies persistent devices', () => {
        const synth: RuntimeGraphDeltaDevice = { id: 'synth-1', type: 'builtin-synth', parameterIds: [] };
        const { initialization, revision, created } = createFixture();
        const delta = createDelta([synth, EQ]);

        const result = initialization.apply(delta);

        expect(result).toEqual({
            acceptance: 'accepted',
            application: 'applied',
            correlation: delta.correlation,
            runtimeRevision: 1,
        });
        expect(created[0]?.addDevice).toHaveBeenCalledExactlyOnceWith('eq-1', 'equalizer', undefined, undefined, [
            'gain',
        ]);
        expect(created[0]?.strip.deviceNodes.map((device) => device.deviceId)).toEqual(['eq-1']);
        expect(revision.current()).toBe(1);
        expect(notifyUser).not.toHaveBeenCalled();
    });
});
