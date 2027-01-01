import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    AutomergeStorageWriteConflictError,
    configureAutomergeStoragePort,
    countPendingAutomergeStorageWrites,
    createAutomergeStoragePreview,
    createAutomergeStorage,
    flushAutomergeStorageWrites,
    resetAutomergeStorageProjections,
    runWithAutomergeStorageTransaction,
} from '../createAutomergeStorage';

/**
 * A hydrate that re-projects the open project keeps the runtime fields an
 * adapter declares local through `projectCommittedLocalState`, the contract the
 * commit path already honours. A hydrate without the option is a project load
 * and starts every field from the document and the store's defaults.
 */

type TestDoc = { [key: string]: unknown };
type TestPort = NonNullable<Parameters<typeof configureAutomergeStoragePort>[0]>;
type Transport = { tempo: number; playing: boolean };

const DEFAULT_TRANSPORT: Transport = { tempo: 120, playing: false };

function configureTestPort(doc: TestDoc): void {
    let headsCounter = 0;
    const port: TestPort = {
        getDoc: () => doc,
        getDocHeads: () => [`head-${headsCounter++}`],
        getSemanticMessage: () => undefined,
        hasDoc: () => true,
        mutateDoc: ({ changeFn }) => {
            changeFn(doc);
        },
    };
    configureAutomergeStoragePort(port);
}

// The store's own sanitizer rebuilds a state from defaults, so the guard the
// adapter runs on inbound values drops the runtime field before it is restored.
function createRuntimeKeepingStorage(): ReturnType<typeof createAutomergeStorage<Transport>> {
    const storage = createAutomergeStorage<Transport>('root', 'state', {
        toCrdt: ({ tempo }) => ({ tempo, playing: false }),
        fromCrdt: (raw) => ({ ...DEFAULT_TRANSPORT, tempo: raw.tempo }),
        hydrateMissing: () => DEFAULT_TRANSPORT,
        projectCommittedLocalState: ({ authorityValue, localValue }) => ({
            ...authorityValue,
            playing: localValue.playing,
        }),
    });
    storage.registerInboundProjector?.(({ value }) => (value === null ? null : { ...value, playing: false }));
    return storage;
}

function createOptedInRuntimeStorage(): ReturnType<typeof createAutomergeStorage<Transport>> {
    return createAutomergeStorage<Transport>('root', 'state', {
        toCrdt: ({ tempo }) => ({ tempo, playing: false }),
        fromCrdt: (raw) => ({ ...DEFAULT_TRANSPORT, tempo: raw.tempo }),
        hydrateMissing: () => DEFAULT_TRANSPORT,
        isLocalRuntimeStateUpdate: ({ currentValue, nextValue }) => currentValue.tempo === nextValue.tempo,
        preserveLocalRuntimeStateOnRecompute: true,
        projectCommittedLocalState: ({ authorityValue, localValue }) => ({
            ...authorityValue,
            playing: localValue.playing,
        }),
    });
}

describe('createAutomergeStorage hydrate with keepLocalRuntimeState', () => {
    beforeEach(() => {
        vi.stubGlobal(
            'requestAnimationFrame',
            vi.fn(() => 1)
        );
        vi.stubGlobal(
            'cancelAnimationFrame',
            vi.fn(() => undefined)
        );
        configureAutomergeStoragePort(null);
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        vi.unstubAllGlobals();
    });

    it('starts every field from the document and defaults when the hydrate is a project load', () => {
        configureTestPort({ state: { tempo: 90 } });
        const storage = createRuntimeKeepingStorage();
        storage.hydrate?.();
        storage.set({ tempo: 90, playing: true });
        flushAutomergeStorageWrites();

        storage.hydrate?.({});

        expect(storage.get()).toEqual({ tempo: 90, playing: false });
    });

    it('keeps the local runtime field and takes the durable field from the document', () => {
        const doc: TestDoc = { state: { tempo: 90 } };
        configureTestPort(doc);
        const storage = createRuntimeKeepingStorage();
        storage.hydrate?.();
        storage.set({ tempo: 90, playing: true });
        flushAutomergeStorageWrites();
        doc.state = { tempo: 150 };

        const changed = storage.hydrate?.({ keepLocalRuntimeState: true });

        expect(changed).toBe(true);
        expect(storage.get()).toEqual({ tempo: 150, playing: true });
    });

    it('keeps the local runtime field while a local write is still pending', () => {
        const doc: TestDoc = { state: { tempo: 90 } };
        configureTestPort(doc);
        const storage = createRuntimeKeepingStorage();
        storage.hydrate?.();
        storage.set({ tempo: 90, playing: true });
        doc.state = { tempo: 150 };

        storage.hydrate?.({ keepLocalRuntimeState: true });

        expect(storage.get()?.playing).toBe(true);
    });

    it('keeps the local runtime field in the committed value a discarded pending write falls back to', () => {
        const doc: TestDoc = { state: { tempo: 90 } };
        configureTestPort(doc);
        const storage = createRuntimeKeepingStorage();
        storage.hydrate?.();
        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 90, playing: true });
        });
        doc.state = { tempo: 150 };
        storage.hydrate?.({ keepLocalRuntimeState: true });

        transaction.abort();

        expect(storage.get()).toEqual({ tempo: 150, playing: true });
    });

    it('hydrates a store that holds no value yet from the document alone', () => {
        configureTestPort({ state: { tempo: 150 } });
        const storage = createRuntimeKeepingStorage();

        storage.hydrate?.({ keepLocalRuntimeState: true });

        expect(storage.get()).toEqual({ tempo: 150, playing: false });
    });

    it('leaves a value its inbound guard rejected rejected', () => {
        const doc: TestDoc = { state: { tempo: 90 } };
        configureTestPort(doc);
        const storage = createRuntimeKeepingStorage();
        storage.hydrate?.();
        storage.set({ tempo: 90, playing: true });
        flushAutomergeStorageWrites();
        storage.registerInboundProjector?.(() => null);
        doc.state = { tempo: 150 };

        storage.hydrate?.({ keepLocalRuntimeState: true });

        expect(storage.get()).toBeNull();
    });

    it('keeps the local runtime field when the document has no slot for the store', () => {
        const doc: TestDoc = { state: { tempo: 90 } };
        configureTestPort(doc);
        const storage = createRuntimeKeepingStorage();
        storage.hydrate?.();
        storage.set({ tempo: 90, playing: true });
        flushAutomergeStorageWrites();
        delete doc.state;

        storage.hydrate?.({ keepLocalRuntimeState: true });

        expect(storage.get()).toEqual({ tempo: 120, playing: true });
    });

    it('hydrates an adapter that declares no local runtime state as it would without the option', () => {
        const doc: TestDoc = { state: { tempo: 90 } };
        configureTestPort(doc);
        const storage = createAutomergeStorage<Transport>('root', 'state', {
            fromCrdt: (raw) => ({ ...DEFAULT_TRANSPORT, tempo: raw.tempo }),
        });
        storage.hydrate?.();
        storage.set({ tempo: 90, playing: true });
        flushAutomergeStorageWrites();
        doc.state = { tempo: 150 };

        const changed = storage.hydrate?.({ keepLocalRuntimeState: true });

        expect(changed).toBe(true);
        expect(storage.get()).toEqual({ tempo: 150, playing: false });
    });

    it('projects opted-in local updates silently without a pending write, then carries them over a foreign abort', () => {
        const doc: TestDoc = { state: { tempo: 90 } };
        configureTestPort(doc);
        const storage = createOptedInRuntimeStorage();
        storage.hydrate?.();
        const notify = vi.fn();
        storage.subscribe?.(notify);
        const raw = structuredClone(doc);

        storage.set({ tempo: 90, playing: true });
        expect(storage.get()).toEqual({ tempo: 90, playing: true });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(doc).toEqual(raw);
        expect(notify).not.toHaveBeenCalled();

        const foreign = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 120, playing: false });
        });
        expect(foreign.status).toBe('returned');
        expect(countPendingAutomergeStorageWrites()).toBe(1);
        storage.set({ tempo: 120, playing: true });
        expect(countPendingAutomergeStorageWrites()).toBe(1);
        expect(notify).not.toHaveBeenCalled();
        foreign.abort();
        expect(storage.get()).toEqual({ tempo: 90, playing: true });
        expect(doc).toEqual(raw);
        expect(notify).toHaveBeenCalledTimes(1);

        storage.setProjected?.({ tempo: 90, playing: false });
        expect(storage.get()).toEqual({ tempo: 90, playing: false });
        expect(notify).toHaveBeenCalledTimes(2);
    });

    it('projects explicit local updates across owners while retaining a newer reentrant commit', () => {
        const doc: TestDoc = { state: { tempo: 90 } };
        let afterPublication: (() => void) | undefined;
        configureAutomergeStoragePort({
            getDoc: () => doc,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                changeFn(doc);
                const listener = afterPublication;
                afterPublication = undefined;
                listener?.();
            },
        });
        const storage = createAutomergeStorage<Transport>('root', 'state', {
            toCrdt: ({ tempo }) => ({ tempo }),
            fromCrdt: (raw) => ({ ...DEFAULT_TRANSPORT, tempo: raw.tempo }),
            isLocalRuntimeStateUpdate: ({ currentValue, nextValue }) => currentValue.tempo === nextValue.tempo,
            projectLocalRuntimeUpdatesAcrossOwners: true,
            projectCommittedLocalState: ({ authorityValue, localValue, previousLocalValue }) => ({
                ...authorityValue,
                playing:
                    !previousLocalValue || previousLocalValue.playing !== localValue.playing
                        ? localValue.playing
                        : authorityValue.playing,
            }),
        });
        storage.hydrate?.();
        const foreign = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 120, playing: false });
        });
        const pending = countPendingAutomergeStorageWrites();
        storage.set({ tempo: 120, playing: true });
        expect(countPendingAutomergeStorageWrites()).toBe(pending);
        foreign.abort();
        expect(storage.get()).toEqual({ tempo: 90, playing: true });
        expect(countPendingAutomergeStorageWrites()).toBe(pending - 1);
        expect(doc.state).toEqual({ tempo: 90 });

        const outer = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 130, playing: false });
        });
        afterPublication = () => {
            const newer = runWithAutomergeStorageTransaction(undefined, () => {
                storage.set({ tempo: 140, playing: true });
            });
            newer.commit();
        };
        outer.commit();
        expect(storage.get()).toEqual({ tempo: 140, playing: true });
        expect(doc.state).toEqual({ tempo: 140 });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('keeps the existing pending-write behavior for an adapter without the new opt-in', () => {
        const doc: TestDoc = { state: { tempo: 90 } };
        configureTestPort(doc);
        const storage = createRuntimeKeepingStorage();
        storage.hydrate?.();

        storage.set({ tempo: 90, playing: true });

        expect(countPendingAutomergeStorageWrites()).toBe(1);
        flushAutomergeStorageWrites();
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('keeps local fields on an opted-in commit but resets them for a new project', () => {
        const doc: TestDoc = { state: { tempo: 90 } };
        configureTestPort(doc);
        const storage = createOptedInRuntimeStorage();
        storage.hydrate?.();
        const foreign = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 120, playing: false });
        });
        expect(foreign.status).toBe('returned');
        storage.set({ tempo: 120, playing: true });

        foreign.commit();

        expect(storage.get()).toEqual({ tempo: 120, playing: true });
        expect(doc.state).toEqual({ tempo: 120, playing: false });
        expect(countPendingAutomergeStorageWrites()).toBe(0);

        resetAutomergeStorageProjections('root');
        expect(storage.get()).toEqual(DEFAULT_TRANSPORT);
    });

    it('commits an earlier owner local view without a later provisional runtime field', () => {
        const doc: TestDoc = { state: { tempo: 90 } };
        configureTestPort(doc);
        const storage = createOptedInRuntimeStorage();
        storage.hydrate?.();
        storage.set({ tempo: 90, playing: true });
        const earlier = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 120, playing: true });
        });
        const later = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 150, playing: false });
        });
        earlier.commit();
        expect(storage.get()).toEqual({ tempo: 150, playing: false });
        later.abort();
        expect(storage.get()).toEqual({ tempo: 120, playing: true });
        expect(doc.state).toEqual({ tempo: 120, playing: false });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('retains only local fields through absent-port deferred owner terminals', () => {
        const storage = createOptedInRuntimeStorage();
        storage.set({ tempo: 90, playing: false });
        flushAutomergeStorageWrites();
        expect(storage.get()).toEqual({ tempo: 90, playing: false });
        expect(countPendingAutomergeStorageWrites()).toBe(0);

        storage.set({ tempo: 90, playing: true });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        const aborted = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 120, playing: false });
        });
        storage.set({ tempo: 120, playing: true });
        aborted.abort();
        expect(storage.get()).toEqual({ tempo: 90, playing: true });
        expect(countPendingAutomergeStorageWrites()).toBe(0);

        const deferred = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 150, playing: false });
        });
        storage.set({ tempo: 150, playing: true });
        deferred.commit();
        expect(storage.get()).toEqual({ tempo: 150, playing: true });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('keeps preview updates isolated and refuses a settled scope before a local projection', () => {
        const doc: TestDoc = { state: { tempo: 90 } };
        configureTestPort(doc);
        const storage = createOptedInRuntimeStorage();
        storage.hydrate?.();
        const raw = structuredClone(doc);
        const notify = vi.fn();
        storage.subscribe?.(notify);
        const preview = createAutomergeStoragePreview(
            new Map([['root', Automerge.from<{ state: { tempo: number } }>({ state: { tempo: 90 } })]])
        );
        try {
            preview.scope(() => {
                storage.set({ tempo: 90, playing: true });
                expect(storage.get()).toEqual({ tempo: 90, playing: true });
            });
        } finally {
            preview.release();
        }
        expect(storage.get()).toEqual({ tempo: 90, playing: false });
        expect(doc).toEqual(raw);
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(notify).not.toHaveBeenCalled();

        let closedScope: (callback: () => void) => void = () => {
            throw new Error('Expected a captured transaction scope');
        };
        const transaction = runWithAutomergeStorageTransaction(undefined, (scope) => {
            closedScope = scope;
        });
        transaction.abort();
        expect(() => closedScope(() => storage.set({ tempo: 90, playing: true }))).toThrow(/already settled/);
        expect(storage.get()).toEqual({ tempo: 90, playing: false });
        expect(doc).toEqual(raw);
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(notify).not.toHaveBeenCalled();

        storage.set(null);
        expect(countPendingAutomergeStorageWrites()).toBe(1);
        flushAutomergeStorageWrites();
        expect(storage.get()).toBeNull();
    });
});

function configureConflictOnCommitPort(
    doc: TestDoc,
    options: { conflictTempo: number; shouldConflict: () => boolean }
): void {
    let headsCounter = 0;
    const port: TestPort = {
        getDoc: () => doc,
        getDocHeads: () => [`head-${headsCounter++}`],
        getSemanticMessage: () => undefined,
        hasDoc: () => true,
        mutateDoc: ({ changeFn }) => {
            if (options.shouldConflict()) {
                doc.state = { tempo: options.conflictTempo };
                throw new AutomergeStorageWriteConflictError('conflict');
            }
            changeFn(doc);
        },
    };
    configureAutomergeStoragePort(port);
}

function commitConflictingTransaction(
    storage: ReturnType<typeof createAutomergeStorage<Transport>>,
    nextValue: Transport,
    setConflictActive: (active: boolean) => void
): unknown {
    const tx3 = runWithAutomergeStorageTransaction(undefined, () => {
        storage.set(nextValue);
    });
    setConflictActive(true);
    try {
        tx3.commit();
        return undefined;
    } catch (error) {
        return error;
    } finally {
        setConflictActive(false);
    }
}

describe('createAutomergeStorage settleStaleCommittedWrite local runtime preservation', () => {
    beforeEach(() => {
        vi.stubGlobal(
            'requestAnimationFrame',
            vi.fn(() => 1)
        );
        vi.stubGlobal(
            'cancelAnimationFrame',
            vi.fn(() => undefined)
        );
        configureAutomergeStoragePort(null);
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        vi.unstubAllGlobals();
    });

    it('preserves committed local runtime fields when a re-entrant write conflicts before tx2 accepts its baseline', () => {
        const doc: TestDoc = { state: { tempo: 90 } };
        let conflictActive = false;
        let conflictError: unknown;
        let injected = false;
        configureConflictOnCommitPort(doc, {
            conflictTempo: 150,
            shouldConflict: () => conflictActive,
        });
        const storage = createOptedInRuntimeStorage();
        storage.hydrate?.();
        expect(storage.get()).toEqual({ tempo: 90, playing: false });

        const observedPlaying: (boolean | undefined)[] = [];
        storage.subscribe?.(() => {
            observedPlaying.push(storage.get()?.playing);
        });

        storage.registerInboundProjector?.(({ value, purpose }) => {
            if (!injected && purpose === 'visible' && value?.tempo === 120) {
                injected = true;
                conflictError = commitConflictingTransaction(storage, { tempo: 130, playing: false }, (active) => {
                    conflictActive = active;
                });
            }
            return value === null ? null : { ...value, playing: false };
        });

        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 120, playing: true });
        });
        tx2.commit();

        expect(injected).toBe(true);
        expect(conflictError).toBeInstanceOf(AutomergeStorageWriteConflictError);
        expect(doc.state).toEqual({ tempo: 150 });
        expect(storage.get()).toEqual({ tempo: 150, playing: true });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(observedPlaying).not.toContain(false);
    });

    it('respects resetAutomergeStorageProjections called before the re-entrant conflict', () => {
        const doc: TestDoc = { state: { tempo: 90 } };
        let conflictActive = false;
        let conflictError: unknown;
        let injected = false;
        configureConflictOnCommitPort(doc, {
            conflictTempo: 150,
            shouldConflict: () => conflictActive,
        });
        const storage = createOptedInRuntimeStorage();
        storage.hydrate?.();

        storage.registerInboundProjector?.(({ value, purpose }) => {
            if (!injected && purpose === 'visible' && value?.tempo === 120) {
                injected = true;
                resetAutomergeStorageProjections('root');
                conflictError = commitConflictingTransaction(storage, { tempo: 130, playing: false }, (active) => {
                    conflictActive = active;
                });
            }
            return value === null ? null : { ...value, playing: false };
        });

        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 120, playing: true });
        });
        tx2.commit();

        expect(injected).toBe(true);
        expect(conflictError).toBeInstanceOf(AutomergeStorageWriteConflictError);
        expect(storage.get()).toEqual({ tempo: 150, playing: false });
    });

    it('respects resetAutomergeStorageProjections called after the re-entrant conflict', () => {
        const doc: TestDoc = { state: { tempo: 90 } };
        let conflictActive = false;
        let conflictError: unknown;
        let injected = false;
        configureConflictOnCommitPort(doc, {
            conflictTempo: 150,
            shouldConflict: () => conflictActive,
        });
        const storage = createOptedInRuntimeStorage();
        storage.hydrate?.();

        storage.registerInboundProjector?.(({ value, purpose }) => {
            if (!injected && purpose === 'visible' && value?.tempo === 120) {
                injected = true;
                conflictError = commitConflictingTransaction(storage, { tempo: 130, playing: false }, (active) => {
                    conflictActive = active;
                });
                resetAutomergeStorageProjections('root');
            }
            return value === null ? null : { ...value, playing: false };
        });

        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 120, playing: true });
        });
        tx2.commit();

        expect(injected).toBe(true);
        expect(conflictError).toBeInstanceOf(AutomergeStorageWriteConflictError);
        expect(storage.get()).toEqual(DEFAULT_TRANSPORT);
    });

    it('respects hydrate({ keepLocalRuntimeState: false }) called before the re-entrant conflict', () => {
        const doc: TestDoc = { state: { tempo: 90 } };
        let conflictActive = false;
        let conflictError: unknown;
        let injected = false;
        configureConflictOnCommitPort(doc, {
            conflictTempo: 150,
            shouldConflict: () => conflictActive,
        });
        const storage = createOptedInRuntimeStorage();
        storage.hydrate?.();

        storage.registerInboundProjector?.(({ value, purpose }) => {
            if (!injected && purpose === 'visible' && value?.tempo === 120) {
                injected = true;
                doc.state = { tempo: 175 };
                storage.hydrate?.({ keepLocalRuntimeState: false });
                conflictError = commitConflictingTransaction(storage, { tempo: 130, playing: false }, (active) => {
                    conflictActive = active;
                });
            }
            return value === null ? null : { ...value, playing: false };
        });

        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 120, playing: true });
        });
        tx2.commit();

        expect(injected).toBe(true);
        expect(conflictError).toBeInstanceOf(AutomergeStorageWriteConflictError);
        expect(storage.get()).toEqual({ tempo: 150, playing: false });
    });

    it('respects hydrate({ keepLocalRuntimeState: false }) called after the re-entrant conflict', () => {
        const doc: TestDoc = { state: { tempo: 90 } };
        let conflictActive = false;
        let conflictError: unknown;
        let injected = false;
        configureConflictOnCommitPort(doc, {
            conflictTempo: 150,
            shouldConflict: () => conflictActive,
        });
        const storage = createOptedInRuntimeStorage();
        storage.hydrate?.();

        storage.registerInboundProjector?.(({ value, purpose }) => {
            if (!injected && purpose === 'visible' && value?.tempo === 120) {
                injected = true;
                conflictError = commitConflictingTransaction(storage, { tempo: 130, playing: false }, (active) => {
                    conflictActive = active;
                });
                doc.state = { tempo: 175 };
                storage.hydrate?.({ keepLocalRuntimeState: false });
            }
            return value === null ? null : { ...value, playing: false };
        });

        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 120, playing: true });
        });
        tx2.commit();

        expect(injected).toBe(true);
        expect(conflictError).toBeInstanceOf(AutomergeStorageWriteConflictError);
        expect(storage.get()).toEqual({ tempo: 175, playing: false });
    });

    it('preserves tx2 local runtime fields on a baseline conflict behind an open later transaction', () => {
        const doc: TestDoc = { state: { tempo: 90 } };
        let conflictActive = false;
        let conflictError: unknown;
        let injected = false;
        configureConflictOnCommitPort(doc, {
            conflictTempo: 150,
            shouldConflict: () => conflictActive,
        });
        const storage = createOptedInRuntimeStorage();
        storage.hydrate?.();

        storage.registerInboundProjector?.(({ value, purpose }) => {
            if (!injected && purpose === 'baseline' && value?.tempo === 120) {
                injected = true;
                conflictError = commitConflictingTransaction(storage, { tempo: 130, playing: false }, (active) => {
                    conflictActive = active;
                });
            }
            return value === null ? null : { ...value, playing: false };
        });

        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 120, playing: true });
        });
        const txLater = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 140, playing: false });
        });

        tx2.commit();
        expect(injected).toBe(true);
        expect(conflictError).toBeInstanceOf(AutomergeStorageWriteConflictError);
        expect(storage.get()).toEqual({ tempo: 140, playing: false });

        txLater.abort();
        expect(storage.get()).toEqual({ tempo: 150, playing: true });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('preserves tx2 local runtime fields on a first write conflict when committedCacheValue is null', () => {
        const doc: TestDoc = {};
        let conflictActive = false;
        let conflictError: unknown;
        let injected = false;
        configureConflictOnCommitPort(doc, {
            conflictTempo: 150,
            shouldConflict: () => conflictActive,
        });
        const storage = createOptedInRuntimeStorage();

        storage.registerInboundProjector?.(({ value, purpose }) => {
            if (!injected && purpose === 'visible' && value?.tempo === 120) {
                injected = true;
                conflictError = commitConflictingTransaction(storage, { tempo: 130, playing: false }, (active) => {
                    conflictActive = active;
                });
            }
            return value === null ? null : { ...value, playing: false };
        });

        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 120, playing: true });
        });
        tx2.commit();

        expect(injected).toBe(true);
        expect(conflictError).toBeInstanceOf(AutomergeStorageWriteConflictError);
        expect(doc.state).toEqual({ tempo: 150 });
        expect(storage.get()).toEqual({ tempo: 150, playing: true });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('does not leak pre-tx2 or conflicting tx3 provisional local runtime fields', () => {
        const doc: TestDoc = { state: { tempo: 90 } };
        let conflictActive = false;
        let conflictError: unknown;
        let injected = false;
        configureConflictOnCommitPort(doc, {
            conflictTempo: 150,
            shouldConflict: () => conflictActive,
        });
        const storage = createOptedInRuntimeStorage();
        storage.hydrate?.();
        storage.set({ tempo: 90, playing: true });
        expect(storage.get()).toEqual({ tempo: 90, playing: true });

        storage.registerInboundProjector?.(({ value, purpose }) => {
            if (!injected && purpose === 'visible' && value?.tempo === 120) {
                injected = true;
                conflictError = commitConflictingTransaction(storage, { tempo: 130, playing: true }, (active) => {
                    conflictActive = active;
                });
            }
            return value === null ? null : { ...value, playing: false };
        });

        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 120, playing: false });
        });
        tx2.commit();

        expect(injected).toBe(true);
        expect(conflictError).toBeInstanceOf(AutomergeStorageWriteConflictError);
        expect(doc.state).toEqual({ tempo: 150 });
        expect(storage.get()).toEqual({ tempo: 150, playing: false });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('leaves non-opt-in adapters dropping local runtime fields on conflict', () => {
        const doc: TestDoc = { state: { tempo: 90 } };
        let conflictActive = false;
        let conflictError: unknown;
        let injected = false;
        configureConflictOnCommitPort(doc, {
            conflictTempo: 150,
            shouldConflict: () => conflictActive,
        });
        const storage = createRuntimeKeepingStorage();
        storage.hydrate?.();

        storage.registerInboundProjector?.(({ value, purpose }) => {
            if (!injected && purpose === 'visible' && value?.tempo === 120) {
                injected = true;
                conflictError = commitConflictingTransaction(storage, { tempo: 130, playing: false }, (active) => {
                    conflictActive = active;
                });
            }
            return value === null ? null : { ...value, playing: false };
        });

        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 120, playing: true });
        });
        tx2.commit();

        expect(injected).toBe(true);
        expect(conflictError).toBeInstanceOf(AutomergeStorageWriteConflictError);
        expect(doc.state).toEqual({ tempo: 150 });
        expect(storage.get()).toEqual({ tempo: 150, playing: false });
    });
});
