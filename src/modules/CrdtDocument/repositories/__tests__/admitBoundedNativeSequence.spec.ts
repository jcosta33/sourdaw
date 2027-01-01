import * as native from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NativePreparationWorker, settleNativePreparationWorkers } from '#/helpers/__tests__/nativePreparationWorker';

import {
    type ProspectiveMutationWorkerRequest,
    type ProspectiveMutationWorkerResult,
} from '../../models/ProspectiveMutationWorkerProtocol';
import { admitBoundedNativeSequence } from '../admitBoundedNativeSequence';
import { requestProspectiveMutation } from '../prospectiveMutationWorkerClient';

const actor = 'aaaaaaaaaaaaaaaa';
const peerActor = 'bbbbbbbbbbbbbbbb';
const float = 0.9517297589061063;
type State = {
    warpStates: { states: { target: { text: string; confidence?: number }; sibling: { text: string } } };
    _storagePublicationEvidence?: { revision: number };
};

beforeEach(() => {
    vi.stubGlobal('Worker', NativePreparationWorker);
});

afterEach(async () => {
    vi.unstubAllGlobals();
    await settleNativePreparationWorkers();
});

function fixture() {
    const initial = native.from<State>(
        {
            warpStates: { states: { target: { text: '' }, sibling: { text: '' } } },
            _storagePublicationEvidence: { revision: 17 },
        },
        { actor }
    );
    let owner = native.clone(initial, { actor });
    for (let index = 0; index < 130; index++) {
        owner = native.change(owner, (draft) => {
            draft.warpStates.states.sibling.text = `Retained owner edit ${index}`;
        });
    }
    const peer = native.change(native.clone(initial, { actor: peerActor }), (draft) => {
        draft.warpStates.states.sibling.text = 'peer authority '.repeat(180);
    });
    const source = native.merge(owner, peer);
    native.free(initial);
    native.free(peer);
    const { target: current, sibling } = source.warpStates.states;
    const base = { states: { target: { text: current.text }, sibling: { text: sibling.text } } };
    const target = { text: 'new markers '.repeat(100), confidence: float };
    const request: ProspectiveMutationWorkerRequest = {
        seed: Uint8Array.from(native.save(source)),
        actor,
        heads: native.getHeads(source),
        message: 'Detect transients',
        time: 7,
        preparationPolicy: 'bounded-native-sequence-v1',
        mutation: {
            kind: 'canonical-json-slot-v1',
            key: 'warpStates',
            baseValue: base,
            value: { states: { ...base.states, target } },
            documentPresence: { slot: base },
        },
    };
    return { source, base, request, target };
}

function ancestorFrontierFixture() {
    const base = native.from<State>(
        {
            warpStates: { states: { target: { text: '' }, sibling: { text: '' } } },
            _storagePublicationEvidence: { revision: 17 },
        },
        { actor }
    );
    const left = native.change(native.clone(base, { actor: peerActor }), (draft) => {
        draft.warpStates.states.sibling.text = 'left peer edit';
    });
    const right = native.change(native.clone(base, { actor: 'cccccccccccccccc' }), (draft) => {
        draft.warpStates.states.sibling.text = 'right peer edit';
    });
    const source = native.merge(native.clone(left), right);
    native.free(base);
    native.free(right);
    const ownLastHash = native.getChangesMetaSince(source, []).findLast((entry) => entry.actor === actor)?.hash;
    const sourceHeads = native.getHeads(source);
    expect(sourceHeads).toHaveLength(2);
    expect(ownLastHash).toBeDefined();
    expect(sourceHeads).not.toContain(ownLastHash);

    const { target: current, sibling } = source.warpStates.states;
    const baseValue = { states: { target: { text: current.text }, sibling: { text: sibling.text } } };
    const target = { text: 'ancestor frontier markers '.repeat(100), confidence: float };
    const request: ProspectiveMutationWorkerRequest = {
        seed: Uint8Array.from(native.save(source)),
        actor,
        heads: sourceHeads,
        message: 'Detect transients',
        time: 7,
        preparationPolicy: 'bounded-native-sequence-v1',
        mutation: {
            kind: 'canonical-json-slot-v1',
            key: 'warpStates',
            baseValue,
            value: { states: { ...baseValue.states, target } },
            documentPresence: { slot: baseValue },
        },
    };
    return { source, left, request, target };
}

function requestNativeChanges(request: ProspectiveMutationWorkerRequest) {
    return requestProspectiveMutation(request, new AbortController().signal);
}

function admit(source: native.Doc<State>, result: ProspectiveMutationWorkerResult, signal: AbortSignal) {
    return admitBoundedNativeSequence({
        source,
        candidate: native.clone(source, { actor }),
        result,
        previousHeads: native.getHeads(source),
        actor,
        key: 'warpStates',
        ownedPath: ['states', 'target'],
        message: 'Detect transients',
        signal,
        assertCurrent: () => undefined,
    });
}

async function expectRefused(source: native.Doc<State>, result: ProspectiveMutationWorkerResult, reason: string) {
    const before = native.toJS(source);
    const heads = native.getHeads(source);
    await expect(admit(source, result, new AbortController().signal)).rejects.toThrow(reason);
    expect(native.getHeads(source)).toEqual(heads);
    expect(native.toJS(source)).toEqual(before);
}

function aliasFirstChange(result: ProspectiveMutationWorkerResult): ProspectiveMutationWorkerResult {
    const [first, ...remaining] = result.changes;
    if (!first) {
        throw new Error('Expected a real native change');
    }
    // The bytes are intact, but this view does not own its whole backing buffer.
    const backing = new Uint8Array(first.length + 1);
    backing.set(first, 1);
    return { ...result, changes: [backing.subarray(1), ...remaining] };
}

function understateOperationCount(result: ProspectiveMutationWorkerResult): ProspectiveMutationWorkerResult {
    const changeCount = result.changes.length;
    return { ...result, sequence: { changeCount, operationCount: changeCount } };
}

const rejectedReplies = [
    {
        scenario: 'a valid native change held by an aliased byte view',
        alter: aliasFirstChange,
        reason: 'Invalid bounded native sequence change',
    },
    {
        scenario: 'a response omitting its first declared change',
        alter: (result: ProspectiveMutationWorkerResult) => ({ ...result, changes: result.changes.slice(1) }),
        reason: 'Invalid native sequence membership',
    },
    {
        scenario: 'a sequence whose actual operations exceed its declaration',
        alter: understateOperationCount,
        reason: 'Native sequence operation membership changed',
    },
];

describe('bounded Detect response admission', () => {
    it.each(rejectedReplies)('refuses $scenario and preserves the live source', async ({ alter, reason }) => {
        const { source, request } = fixture();
        try {
            const result = await requestNativeChanges(request);
            expect(result.changes.length).toBeGreaterThan(1);
            await expectRefused(source, alter(result), reason);
        } finally {
            native.free(source);
        }
    });

    it('refuses an otherwise valid sequence that claims the old frontier', async () => {
        const { source, request } = fixture();
        try {
            const result = await requestNativeChanges(request);
            expect(result.heads).not.toEqual(request.heads);
            await expectRefused(
                source,
                { ...result, heads: request.heads },
                'Native sequence final membership or heads changed'
            );
        } finally {
            native.free(source);
        }
    });

    it('refuses when the captured source cannot supply its own history metadata', async () => {
        const { source, request } = fixture();
        try {
            const result = await requestNativeChanges(request);
            const readMetadata = vi.spyOn(native.getBackend(source), 'getChangeMetaByHash').mockReturnValueOnce(null);
            try {
                await expectRefused(source, result, 'Native source history metadata is unavailable');
                expect(readMetadata).toHaveBeenCalledTimes(1);
            } finally {
                readMetadata.mockRestore();
            }
        } finally {
            native.free(source);
        }
    });

    it('refuses a sequence encoded for a different actual actor', async () => {
        const { source, request } = fixture();
        try {
            const foreign = await requestNativeChanges({ ...request, actor: peerActor });
            const first = foreign.changes[0];
            if (!first) {
                throw new Error('Expected a real peer change');
            }
            expect(native.decodeChange(first).actor).toBe(peerActor);
            await expectRefused(source, foreign, 'Native sequence changed captured authority');
        } finally {
            native.free(source);
        }
    });

    it('refuses an actual canonical mutation of a different root slot', async () => {
        const { source, request } = fixture();
        try {
            const unowned = await requestNativeChanges({
                ...request,
                mutation: { kind: 'canonical-json-slot-v1', key: 'unowned', baseValue: null, value: { changed: true } },
            });
            expect(unowned.changes).toHaveLength(1);
            const [control] = native.applyChanges(native.clone(source, { actor }), unowned.changes);
            try {
                expect(control).toHaveProperty('unowned', { changed: true });
                await expectRefused(source, unowned, 'Prospective mutation Worker changed an unowned slot');
            } finally {
                native.free(control);
            }
        } finally {
            native.free(source);
        }
    });

    it('refuses a native change that only retires publication evidence', async () => {
        const { source, request } = fixture();
        const control = native.change(
            native.clone(source, { actor }),
            { message: request.message, time: request.time },
            (draft) => {
                delete draft._storagePublicationEvidence;
            }
        );
        try {
            const last = native.getLastLocalChange(control);
            if (!last) {
                throw new Error('Expected the actual retirement change');
            }
            expect(control._storagePublicationEvidence).toBeUndefined();
            expect(control.warpStates).toEqual(source.warpStates);
            await expectRefused(
                source,
                {
                    changes: [Uint8Array.from(last)],
                    heads: native.getHeads(control),
                    sequence: { changeCount: 1, operationCount: native.decodeChange(last).ops.length },
                },
                'Prospective mutation Worker changed only publication evidence'
            );
        } finally {
            native.free(control);
            native.free(source);
        }
    });

    it('retains native peer history and exact values across private slices', async () => {
        const { source, request, target } = fixture();
        const sourceValue = native.toJS(source);
        const sourceHistory = native.getChangesMetaSince(source, []);
        const sourceHeads = native.getHeads(source);
        expect(sourceHeads).toHaveLength(2);
        const observedHistory = vi.spyOn(native.getBackend(source), 'getChangeMetaByHash');
        let prepared: native.Doc<State> | undefined;
        try {
            const result = await requestNativeChanges(request);
            expect(result.changes.length).toBeGreaterThan(1);
            prepared = await admit(source, result, new AbortController().signal);
            expect(observedHistory.mock.calls.map(([hash]) => hash).toSorted()).toEqual(
                sourceHistory.map((entry) => entry.hash).toSorted()
            );
            expect(native.getHeads(prepared)).toEqual(result.heads);
            expect(native.getActorId(prepared)).toBe(actor);
            expect(native.getChangesMetaSince(prepared, sourceHeads)).toHaveLength(result.changes.length);
            expect(native.getChangesMetaSince(prepared, []).slice(0, sourceHistory.length)).toEqual(sourceHistory);
            expect(prepared.warpStates.states.target).toEqual(target);
            expect(prepared.warpStates.states.sibling).toEqual(sourceValue.warpStates.states.sibling);
            expect(prepared._storagePublicationEvidence).toBeUndefined();
            expect(native.toJS(source)).toEqual(sourceValue);
            expect(native.getHeads(source)).toEqual(sourceHeads);
            const finalChange = native.getChangesMetaSince(prepared, sourceHeads).at(-1);
            if (!finalChange) {
                throw new Error('Missing final change');
            }
            prepared = native.change(prepared, (draft) => {
                draft.warpStates.states.target.text = 'subsequent real edit';
            });
            const nextChange = native.getChangesMetaSince(prepared, [...result.heads])[0];
            expect(nextChange?.seq).toBe(finalChange.seq + 1);
            expect(nextChange?.startOp).toBe(finalChange.maxOp + 1);
        } finally {
            observedHistory.mockRestore();
            if (prepared) {
                native.free(prepared);
            }
            native.free(source);
        }
    });

    it('refuses a valid same-slot sibling edit with current actor and dependencies', async () => {
        const { source, base, request } = fixture();
        const before = native.toJS(source);
        try {
            const wrongTarget = await requestNativeChanges({
                ...request,
                mutation: { ...request.mutation, value: { states: { ...base.states, sibling: { text: 'foreign' } } } },
            });
            await expect(admit(source, wrongTarget, new AbortController().signal)).rejects.toThrow(
                'Prospective mutation Worker changed outside its owned path'
            );
            expect(native.toJS(source)).toEqual(before);
        } finally {
            native.free(source);
        }
    });

    it('rejects a corrupt final checksum after a private prefix and preserves the source', async () => {
        const { source, request } = fixture();
        const before = native.toJS(source);
        try {
            const result = await requestNativeChanges(request);
            expect(result.changes.length).toBeGreaterThan(1);
            const bytes = result.changes.at(-1);
            if (!bytes) {
                throw new Error('Expected final change');
            }
            bytes[4] = (bytes[4] ?? 0) ^ 0xff;
            await expect(admit(source, result, new AbortController().signal)).rejects.toThrow(
                'invalid change checksum'
            );
            expect(native.toJS(source)).toEqual(before);
            expect(native.getHeads(source)).toEqual(request.heads);
        } finally {
            native.free(source);
        }
    });

    it('cancels from a host task while the candidate is still private', async () => {
        const { source, request } = fixture();
        const before = native.toJS(source);
        const controller = new AbortController();
        try {
            const result = await requestNativeChanges(request);
            const pending = admit(source, result, controller.signal);
            const channel = new MessageChannel();
            channel.port1.onmessage = () => {
                channel.port1.close();
                channel.port2.close();
                controller.abort(new Error('Preparation cancelled'));
            };
            channel.port2.postMessage(undefined);
            await expect(pending).rejects.toThrow('Preparation cancelled');
            expect(native.toJS(source)).toEqual(before);
        } finally {
            native.free(source);
        }
    });

    it('admits a canonical sequence when this actor’s own last change is only an ancestor of the frontier', async () => {
        const { source, left, request, target } = ancestorFrontierFixture();
        let prepared: native.Doc<State> | undefined;
        try {
            const result = await requestNativeChanges(request);
            expect(result.changes.length).toBeGreaterThan(1);
            const [first] = result.changes;
            if (!first) {
                throw new Error('Expected a first sequence change');
            }
            expect([...native.decodeChange(first).deps].sort()).toEqual([...request.heads].sort());

            prepared = await admit(source, result, new AbortController().signal);
            expect(native.getHeads(prepared)).toEqual(result.heads);
            expect(prepared.warpStates.states.target).toEqual(target);
        } finally {
            if (prepared) {
                native.free(prepared);
            }
            native.free(left);
            native.free(source);
        }
    });

    it('refuses a sequence chunk that adds this actor’s non-head ancestor as an extra dependency', async () => {
        const { source, left, request } = ancestorFrontierFixture();
        try {
            const result = await requestNativeChanges(request);
            const [first, ...remaining] = result.changes;
            if (!first) {
                throw new Error('Expected a first sequence change');
            }
            const decoded = native.decodeChange(first);
            const ownLastHash = native.getChangesMetaSince(source, []).findLast((entry) => entry.actor === actor)?.hash;
            if (!ownLastHash) {
                throw new Error('Expected an earlier own change');
            }
            const { hash: _hash, ...template } = decoded;
            expect(decoded.deps).not.toContain(ownLastHash);
            const forged = Uint8Array.from(native.encodeChange({ ...template, deps: [...decoded.deps, ownLastHash] }));
            expect(native.decodeChange(forged).deps).toHaveLength(decoded.deps.length + 1);
            await expectRefused(
                source,
                { ...result, changes: [forged, ...remaining] },
                'Native sequence changed captured authority'
            );
        } finally {
            native.free(left);
            native.free(source);
        }
    });

    it('refuses a sequence chunk that repeats an existing dependency hash', async () => {
        const { source, left, request } = ancestorFrontierFixture();
        try {
            const result = await requestNativeChanges(request);
            const [first, ...remaining] = result.changes;
            if (!first) {
                throw new Error('Expected a first sequence change');
            }
            const decoded = native.decodeChange(first);
            const repeated = decoded.deps[0];
            if (!repeated) {
                throw new Error('Expected at least one dependency hash');
            }
            const { hash: _hash, ...template } = decoded;
            const forged = Uint8Array.from(native.encodeChange({ ...template, deps: [...decoded.deps, repeated] }));
            expect(decoded.deps.length).toBeGreaterThan(0);
            expect(native.decodeChange(forged).deps).toHaveLength(decoded.deps.length + 1);
            await expectRefused(
                source,
                { ...result, changes: [forged, ...remaining] },
                'Native sequence changed captured authority'
            );
        } finally {
            native.free(left);
            native.free(source);
        }
    });

    it('keeps a zero-operation reply on the captured heads', async () => {
        const { source, request, base } = fixture();
        try {
            const result = await requestNativeChanges({
                ...request,
                mutation: { ...request.mutation, value: base },
            });
            expect(result.sequence).toEqual({ changeCount: 0, operationCount: 0 });
            const prepared = await admit(source, result, new AbortController().signal);
            try {
                expect(native.getHeads(prepared)).toEqual(request.heads);
                expect(prepared._storagePublicationEvidence).toEqual({ revision: 17 });
            } finally {
                native.free(prepared);
            }
        } finally {
            native.free(source);
        }
    });
});
