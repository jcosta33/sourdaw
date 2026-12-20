import { describe, expect, it, vi } from 'vitest';

import { createRuntimeGraphDeltaApplication } from '../createRuntimeGraphDeltaApplication';
import { createRuntimeGraphRevision } from '../createRuntimeGraphRevision';

import { RuntimeGraphMutationFailure, RuntimeGraphMutationRejected, type TrackNode } from '../../../engine/TrackNode';

const CORRELATION = { appRevision: 0, projectRevision: 'p-1' };
const SOURCE_NODE = { id: 'track-1', kind: 'audio', devices: [] };

const OUTPUT_INPUT = {
    schemaVersion: 1,
    command: 'set-track-output',
    correlation: CORRELATION,
    nodes: [SOURCE_NODE],
    edges: [{ kind: 'output', sourceId: 'track-1', targetId: 'master' }],
    parameters: [],
};

const INITIALIZATION_INPUT = {
    schemaVersion: 1,
    command: 'initialize-track-strip',
    correlation: CORRELATION,
    nodes: [SOURCE_NODE],
    output: { kind: 'output', sourceId: 'track-1', targetId: 'master' },
    parameters: [],
};

function createFixture() {
    const revision = createRuntimeGraphRevision();
    const source = {
        trackId: 'track-1',
        strip: { trackId: 'track-1', deviceNodes: [], outputId: 'master' },
        hasRetiredCrumbsWorklets: vi.fn(() => true),
        rehydrateRetiredCrumbsWorklets: vi.fn(() => ['crumbs']),
        setOutput: vi.fn(() => true),
        applyDeviceChain: vi.fn(() => true),
    };
    const nodes = new Map<string, unknown>();
    const isCurrent = vi.fn(() => true);
    const hasDestination = vi.fn((outputId: string) => outputId === 'master');
    let beforeMutation: () => void = () => {};

    const createTrackNode = vi.fn(() => source as unknown as TrackNode);
    const application = createRuntimeGraphDeltaApplication({
        readRevision: revision.current,
        readProjectRevisionValidator: revision.projectRevisionValidator,
        readTopologyValidator: revision.topologyValidator,
        mutateRuntimeGraph: (operation) => {
            beforeMutation();
            return revision.mutate(operation);
        },
        recordRuntimeGraphMutation: revision.recordMutation,
        isCurrentCrumbsRetirement: isCurrent,
        isFallback: () => false,
        readTrackNode: (trackId) => nodes.get(trackId) as TrackNode | undefined,
        readToasterPadBinding: () => undefined,
        hasOutputDestination: hasDestination,
        ensureTrackStripInGraph: vi.fn(),
        createTrackNode,
        registerTrackNode: (trackId, node) => {
            nodes.set(trackId, node);
        },
        unregisterTrackNode: (trackId) => {
            nodes.delete(trackId);
        },
        setTrackOutputTransaction: () => ({ value: undefined, changed: true }),
    });
    return {
        application,
        revision,
        source,
        nodes,
        createTrackNode,
        isCurrent,
        hasDestination,
        setBeforeMutation: (callback: () => void) => {
            beforeMutation = callback;
        },
    };
}

describe('createRuntimeGraphDeltaApplication', () => {
    it('discards absent and changed sources, and consumes a matching slot', () => {
        const { application, source, nodes } = createFixture();
        const token = Symbol('root');
        expect(application.initializeRetiredCrumbsFromSnapshot(INITIALIZATION_INPUT, token).status).toBe('discarded');
        nodes.set('track-1', source);
        Object.assign(source.strip, { outputId: undefined });
        expect(application.initializeRetiredCrumbsFromSnapshot(INITIALIZATION_INPUT, token).status).toBe('discarded');
        source.strip.outputId = 'elsewhere';
        expect(application.initializeRetiredCrumbsFromSnapshot(INITIALIZATION_INPUT, token).status).toBe('discarded');
        source.strip.outputId = 'master';
        expect(application.initializeRetiredCrumbsFromSnapshot(INITIALIZATION_INPUT, token)).toMatchObject({
            status: 'rehydrated',
            deviceIds: ['crumbs'],
        });
        source.hasRetiredCrumbsWorklets.mockReturnValue(false);
        expect(application.initializeRetiredCrumbsFromSnapshot(INITIALIZATION_INPUT, token).status).toBe('discarded');
    });

    it('retains a matching slot when destination or validator is temporarily unavailable', () => {
        const { application, source, nodes, hasDestination, revision } = createFixture();
        nodes.set('track-1', source);
        hasDestination.mockReturnValue(false);
        expect(application.initializeRetiredCrumbsFromSnapshot(INITIALIZATION_INPUT, Symbol()).status).toBe('retry');
        hasDestination.mockReturnValue(true);
        revision.setTopologyValidator(() => false);
        expect(application.initializeRetiredCrumbsFromSnapshot(INITIALIZATION_INPUT, Symbol()).status).toBe('retry');
        expect(source.rehydrateRetiredCrumbsWorklets).not.toHaveBeenCalled();
    });

    it('rechecks token and destination inside mutation', () => {
        const { application, source, nodes, isCurrent, hasDestination, setBeforeMutation, revision } = createFixture();
        nodes.set('track-1', source);
        setBeforeMutation(() => isCurrent.mockReturnValue(false));
        expect(application.initializeRetiredCrumbsFromSnapshot(INITIALIZATION_INPUT, Symbol()).status).toBe(
            'discarded'
        );
        expect(revision.current()).toBe(0);
        isCurrent.mockReturnValue(true);
        setBeforeMutation(() => hasDestination.mockReturnValue(false));
        expect(application.initializeRetiredCrumbsFromSnapshot(INITIALIZATION_INPUT, Symbol()).status).toBe('retry');
        expect(source.rehydrateRetiredCrumbsWorklets).not.toHaveBeenCalled();
        expect(revision.current()).toBe(0);
    });

    it('retries a reversible re-add rejection and discards an uncertain failure', () => {
        const { application, source, nodes } = createFixture();
        nodes.set('track-1', source);
        source.rehydrateRetiredCrumbsWorklets.mockImplementationOnce(() => {
            throw new RuntimeGraphMutationRejected('refused', new Error('fixture'));
        });
        expect(application.initializeRetiredCrumbsFromSnapshot(INITIALIZATION_INPUT, Symbol()).status).toBe('retry');
        source.rehydrateRetiredCrumbsWorklets.mockImplementationOnce(() => {
            throw new Error('uncertain');
        });
        expect(application.initializeRetiredCrumbsFromSnapshot(INITIALIZATION_INPUT, Symbol()).status).toBe(
            'discarded'
        );
    });

    it('discards a changed live target even when it changes at mutation time', () => {
        const { application, source, nodes, hasDestination, setBeforeMutation } = createFixture();
        const target = { strip: { trackId: 'bus-1', deviceNodes: [] as Array<{ deviceId: string; type: string }> } };
        source.strip.outputId = 'bus-1';
        nodes.set('track-1', source);
        nodes.set('bus-1', target);
        hasDestination.mockReturnValue(true);
        const input = {
            ...INITIALIZATION_INPUT,
            nodes: [SOURCE_NODE, { id: 'bus-1', kind: 'bus', devices: [] }],
            output: { kind: 'output', sourceId: 'track-1', targetId: 'bus-1' },
        };
        target.strip.deviceNodes.push({ deviceId: 'foreign', type: 'builtin-gain' });
        expect(application.initializeRetiredCrumbsFromSnapshot(input, Symbol()).status).toBe('discarded');
        target.strip.deviceNodes.length = 0;
        setBeforeMutation(() => target.strip.deviceNodes.push({ deviceId: 'foreign', type: 'builtin-gain' }));
        expect(application.initializeRetiredCrumbsFromSnapshot(input, Symbol()).status).toBe('discarded');
        expect(source.rehydrateRetiredCrumbsWorklets).not.toHaveBeenCalled();
    });

    it('reports a changed graph without replay when the root changes during re-add', () => {
        const { application, source, nodes, isCurrent, revision } = createFixture();
        nodes.set('track-1', source);
        source.rehydrateRetiredCrumbsWorklets.mockImplementationOnce(() => {
            isCurrent.mockReturnValue(false);
            return ['crumbs'];
        });
        expect(application.initializeRetiredCrumbsFromSnapshot(INITIALIZATION_INPUT, Symbol())).toMatchObject({
            status: 'discarded',
            graph: { application: 'needs-reconcile', runtimeRevision: 1 },
        });
        expect(revision.current()).toBe(1);
    });

    it('rechecks ownership after a reentrant admission validator', () => {
        const { application, source, nodes, isCurrent, revision } = createFixture();
        nodes.set('track-1', source);
        let calls = 0;
        revision.setTopologyValidator(() => {
            calls++;
            if (calls === 2) {
                isCurrent.mockReturnValue(false);
            }
            return true;
        });
        expect(application.initializeRetiredCrumbsFromSnapshot(INITIALIZATION_INPUT, Symbol()).status).toBe(
            'discarded'
        );
        expect(source.rehydrateRetiredCrumbsWorklets).not.toHaveBeenCalled();
        expect(revision.current()).toBe(0);
    });

    it('discards an irreversible failure without claiming a retry', () => {
        const { application, source, nodes, revision } = createFixture();
        nodes.set('track-1', source);
        source.rehydrateRetiredCrumbsWorklets.mockImplementationOnce(() => {
            throw new RuntimeGraphMutationFailure(
                { application: 'needs-reconcile', reason: 'partial graph' },
                new Error('failure')
            );
        });
        expect(application.initializeRetiredCrumbsFromSnapshot(INITIALIZATION_INPUT, Symbol())).toMatchObject({
            status: 'discarded',
            graph: { application: 'needs-reconcile' },
        });
        expect(revision.current()).toBe(1);
    });

    it('discards malformed retired initialization before touching the graph', () => {
        const { application, source, revision } = createFixture();
        expect(application.initializeRetiredCrumbsFromSnapshot({ schemaVersion: 2 }, Symbol())).toMatchObject({
            status: 'discarded',
            graph: { acceptance: 'rejected', application: 'not-applied' },
        });
        expect(source.rehydrateRetiredCrumbsWorklets).not.toHaveBeenCalled();
        expect(revision.current()).toBe(0);
    });

    it('refuses input the compiler rejects, with the compiler reason', () => {
        const { application, revision } = createFixture();

        expect(application.apply({ schemaVersion: 2 })).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'Runtime graph delta schema version or command is unsupported',
        });
        expect(revision.current()).toBe(0);
    });

    it('dispatches an output delta to the output edge', () => {
        const { application, source, nodes } = createFixture();
        nodes.set('track-1', source);

        expect(application.apply(OUTPUT_INPUT)).toMatchObject({ application: 'applied', runtimeRevision: 1 });
        expect(source.setOutput).toHaveBeenCalledExactlyOnceWith('master');
        expect(source.applyDeviceChain).not.toHaveBeenCalled();
    });

    it('dispatches an initialization snapshot to strip initialization', () => {
        const { application, createTrackNode } = createFixture();

        expect(application.apply(INITIALIZATION_INPUT)).toMatchObject({ application: 'applied', runtimeRevision: 1 });
        expect(createTrackNode).toHaveBeenCalledExactlyOnceWith('track-1');
    });

    it('initializes a strip from a snapshot entrypoint', () => {
        const { application, nodes } = createFixture();

        expect(application.initializeTrackStripFromSnapshot(INITIALIZATION_INPUT)).toMatchObject({
            application: 'applied',
            runtimeRevision: 1,
        });
        expect(nodes.has('track-1')).toBe(true);
    });

    it('refuses any other command at the snapshot entrypoint without touching the graph', () => {
        const { application, source, nodes, revision } = createFixture();
        nodes.set('track-1', source);

        expect(application.initializeTrackStripFromSnapshot(OUTPUT_INPUT)).toEqual({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'Runtime strip initialization requires an initialization snapshot',
        });
        expect(source.setOutput).not.toHaveBeenCalled();
        expect(revision.current()).toBe(0);
    });
});
