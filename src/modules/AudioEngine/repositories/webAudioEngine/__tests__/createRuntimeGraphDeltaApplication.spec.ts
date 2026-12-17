import { describe, expect, it, vi } from 'vitest';

import { createRuntimeGraphDeltaApplication } from '../createRuntimeGraphDeltaApplication';
import { createRuntimeGraphRevision } from '../createRuntimeGraphRevision';

import type { TrackNode } from '../../../engine/TrackNode';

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
    it('requires an existing routed matching strip and consumes its retired slot', () => {
        const { application, source, nodes } = createFixture();
        const token = Symbol('root');
        expect(application.initializeRetiredCrumbsFromSnapshot(INITIALIZATION_INPUT, token).acceptance).toBe(
            'rejected'
        );
        nodes.set('track-1', source);
        source.strip.outputId = 'elsewhere';
        expect(application.initializeRetiredCrumbsFromSnapshot(INITIALIZATION_INPUT, token).acceptance).toBe(
            'rejected'
        );
        source.strip.outputId = 'master';
        expect(application.initializeRetiredCrumbsFromSnapshot(INITIALIZATION_INPUT, token).application).toBe(
            'applied'
        );
        source.rehydrateRetiredCrumbsWorklets.mockReturnValue([]);
        expect(application.initializeRetiredCrumbsFromSnapshot(INITIALIZATION_INPUT, token).acceptance).toBe(
            'rejected'
        );
    });

    it('refuses unrouted and missing destination before touching retired slots', () => {
        const { application, source, nodes, hasDestination } = createFixture();
        nodes.set('track-1', source);
        Object.assign(source.strip, { outputId: undefined });
        expect(application.initializeRetiredCrumbsFromSnapshot(INITIALIZATION_INPUT, Symbol()).acceptance).toBe(
            'rejected'
        );
        source.strip.outputId = 'master';
        hasDestination.mockReturnValue(false);
        expect(application.initializeRetiredCrumbsFromSnapshot(INITIALIZATION_INPUT, Symbol()).application).toBe(
            'needs-reconcile'
        );
        expect(source.rehydrateRetiredCrumbsWorklets).not.toHaveBeenCalled();
    });

    it('rechecks root token and graph destination inside mutation', () => {
        const { application, source, nodes, isCurrent, hasDestination, setBeforeMutation, revision } = createFixture();
        nodes.set('track-1', source);
        setBeforeMutation(() => isCurrent.mockReturnValue(false));
        expect(application.initializeRetiredCrumbsFromSnapshot(INITIALIZATION_INPUT, Symbol()).acceptance).toBe(
            'rejected'
        );
        expect(revision.current()).toBe(0);
        isCurrent.mockReturnValue(true);
        setBeforeMutation(() => hasDestination.mockReturnValue(false));
        expect(application.initializeRetiredCrumbsFromSnapshot(INITIALIZATION_INPUT, Symbol()).acceptance).toBe(
            'rejected'
        );
        expect(source.rehydrateRetiredCrumbsWorklets).not.toHaveBeenCalled();
        expect(revision.current()).toBe(0);
    });

    it('refuses a project topology mismatch before changing a retired slot', () => {
        const { application, source, nodes, revision } = createFixture();
        nodes.set('track-1', source);
        revision.setTopologyValidator(() => false);
        expect(application.initializeRetiredCrumbsFromSnapshot(INITIALIZATION_INPUT, Symbol()).acceptance).toBe(
            'rejected'
        );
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
