import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';

import { getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';

const UNDO_SESSION_KEY = 'sourdaw-undo-session';
// Large enough to hold a halved mirror, far too small for the whole stack the
// oversized case pushes, so a refusal has to shrink the mirror to land at all.
const MIRROR_QUOTA_BYTES = 4096;
const OVERSIZED_STACK_ENTRY_COUNT = 60;
const SUPPORTED_SESSION_ACTION_TYPES = [
    'replayGeneratedMidi',
    'selectTake',
    'setMasterGain',
    'setTempo',
    'stopPlayback',
    'toggleMetronome',
    'togglePlayback',
] as const;

describe('deferred boot session restore', () => {
    async function pendingRestore(
        value: unknown = {
            past: [
                {
                    id: 'saved-tempo',
                    kind: 'action',
                    label: 'Saved tempo',
                    timestamp: 1,
                    source: 'manual',
                    action: { type: 'setTempo', payload: { bpm: 120 } },
                    inverseAction: { type: 'setTempo', payload: { bpm: 100 } },
                },
            ],
            future: [],
            projectId: 'saved-project',
            witness: 'saved-root',
        }
    ) {
        vi.resetModules();
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(value));
        const subject = await import('../undoStore');
        let documentAvailable = false;
        const validateEntry = vi.fn(() => documentAvailable);
        const contracts = [
            {
                actionType: 'setTempo',
                operationVersion: 1,
                role: 'forward' as const,
                validateArguments: () => true,
                validateEntry,
            },
        ];
        subject.hydrateUndoStoreFromSession(contracts, true);
        return {
            subject,
            validateEntry,
            contracts,
            installDocument: () => {
                documentAvailable = true;
            },
        };
    }

    it('keeps pending bytes and hides entries through a pre-root mirror microtask', async () => {
        const pending = await pendingRestore();
        const serialized = sessionStorage.getItem(UNDO_SESSION_KEY);
        await flushPersistence();
        expect(sessionStorage.getItem(UNDO_SESSION_KEY)).toBe(serialized);
        expect(pending.subject.undoStore.value).toEqual({ past: [], future: [] });
        expect(pending.validateEntry).not.toHaveBeenCalled();
        pending.installDocument();
        pending.subject.reconcileUndoStoreForProject('saved-project', () => 'saved-root');
        expect(pending.validateEntry).toHaveBeenCalledOnce();
        expect(pending.subject.undoStore.value?.past.map((entry) => entry.id)).toEqual(['saved-tempo']);
    });

    it('hydrates the captured bytes even when the stored mirror changes before reconcile', async () => {
        const pending = await pendingRestore();
        sessionStorage.setItem(
            UNDO_SESSION_KEY,
            JSON.stringify({ past: [], future: [], projectId: 'saved-project', witness: 'saved-root' })
        );
        pending.installDocument();
        pending.subject.reconcileUndoStoreForProject('saved-project', () => 'saved-root');
        expect(pending.subject.undoStore.value?.past.map((entry) => entry.id)).toEqual(['saved-tempo']);
    });

    it('keeps live history usable when session storage refuses access', async () => {
        vi.resetModules();
        const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
            throw new Error('denied');
        });
        const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new Error('denied');
        });
        const remove = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
            throw new Error('denied');
        });
        try {
            const subject = await import('../undoStore');
            subject.hydrateUndoStoreFromSession([], true);
            subject.reconcileUndoStoreForProject('live-project', () => 'live-root');
            const entry = {
                id: 'live',
                kind: 'callback' as const,
                label: 'Live',
                timestamp: 1,
                source: 'manual' as const,
                undo: () => {},
                redo: () => {},
            };
            subject.pushUndo(entry);
            await flushPersistence();
            expect(get).toHaveBeenCalledWith(UNDO_SESSION_KEY);
            expect(set).toHaveBeenCalledWith(UNDO_SESSION_KEY, expect.any(String));
            expect(remove).toHaveBeenCalledWith(UNDO_SESSION_KEY);
            expect(subject.undoStore.value?.past).toEqual([entry]);
        } finally {
            get.mockRestore();
            set.mockRestore();
            remove.mockRestore();
        }
    });

    it.each([
        ['other-project', 'saved-root'],
        ['saved-project', 'divergent-root'],
        [undefined, 'saved-root'],
    ])('rejects owner %s / %s before any document-dependent validation', async (projectId, witness) => {
        const pending = await pendingRestore();
        pending.installDocument();
        pending.subject.reconcileUndoStoreForProject(projectId, () => witness);
        expect(pending.validateEntry).not.toHaveBeenCalled();
        expect(pending.subject.undoStore.value).toEqual({ past: [], future: [] });
        pending.subject.reconcileUndoStoreForProject('saved-project', () => 'saved-root');
        expect(pending.subject.undoStore.value).toEqual({ past: [], future: [] });
    });

    it('does not replace a pending snapshot or rehydrate a settled one on repeated registration', async () => {
        const pending = await pendingRestore();
        const serialized = sessionStorage.getItem(UNDO_SESSION_KEY);
        pending.subject.hydrateUndoStoreFromSession(pending.contracts, true);
        await flushPersistence();
        expect(sessionStorage.getItem(UNDO_SESSION_KEY)).toBe(serialized);
        pending.installDocument();
        pending.subject.reconcileUndoStoreForProject('saved-project', () => 'saved-root');
        const restored = pending.subject.undoStore.value;
        pending.subject.hydrateUndoStoreFromSession(pending.contracts, true);
        expect(pending.subject.undoStore.value).toBe(restored);
    });

    it('invalidates pending history on an explicit project-history clear', async () => {
        const pending = await pendingRestore();
        const { clearUndoHistory } = await import('../clearUndoHistory');
        clearUndoHistory();
        pending.installDocument();
        pending.subject.reconcileUndoStoreForProject('saved-project', () => 'saved-root');
        expect(pending.validateEntry).not.toHaveBeenCalled();
        expect(pending.subject.undoStore.value).toEqual({ past: [], future: [] });
    });

    it('does not resurrect a pending entry when validation clears project authority', async () => {
        const pending = await pendingRestore();
        pending.installDocument();
        pending.validateEntry.mockImplementationOnce(() => {
            pending.subject.clearUndoStoreOwner();
            pending.subject.undoStore.set({ past: [], future: [] });
            return true;
        });
        pending.subject.reconcileUndoStoreForProject('saved-project', () => 'saved-root');
        expect(pending.subject.undoStore.value).toEqual({ past: [], future: [] });
    });

    it('rejects a document witness that changes during entry validation', async () => {
        const pending = await pendingRestore();
        pending.installDocument();
        let witness = 'saved-root';
        pending.validateEntry.mockImplementationOnce(() => {
            witness = 'divergent-root';
            return true;
        });
        pending.subject.reconcileUndoStoreForProject('saved-project', () => witness);
        expect(pending.subject.undoStore.value).toEqual({ past: [], future: [] });
    });

    it.each([
        { past: [], future: [], projectId: 'saved-project', witness: 'saved-root' },
        { past: [{ kind: 'action' }], future: [], projectId: 'saved-project', witness: 'saved-root' },
        { past: [], future: [] },
    ])('keeps empty, malformed and unowned legacy mirrors fail-safe', async (wire) => {
        const pending = await pendingRestore(wire);
        pending.installDocument();
        pending.subject.reconcileUndoStoreForProject('saved-project', () => 'saved-root');
        expect(pending.subject.undoStore.value).toEqual({ past: [], future: [] });
    });
});

describe('undoStore / pre-MIDI-routing restoreTrack session entries', () => {
    const routingPatch = {
        trackId: 'survivor',
        expected: { outputId: 'master', sends: [] },
        replacement: { outputId: 'track-1', sends: [] },
    };
    const legacyPayload = {
        trackId: 'track-1',
        trackSnapshot: { id: 'track-1' },
        trackName: 'Track 1',
        trackKind: 'audio',
        trackGain: 0.8,
        trackParentId: null,
        trackIndex: 0,
        wasSelected: false,
        routingPatches: [routingPatch],
        automationLaneSnapshots: [],
        clipSatellites: [],
        midiNotesByClipId: {},
        midiCcByClipId: {},
        midiPitchBendByClipId: {},
        takeLaneSnapshots: [],
        sidechainRouteSnapshots: [],
        ownedModulatorSnapshots: [],
        incomingModulationMappingSnapshots: [],
    };

    function storedEntry(payload: unknown) {
        return {
            id: 'legacy-restore-track',
            kind: 'action',
            label: 'Restore track',
            timestamp: 1,
            source: 'manual',
            actionOperationVersion: 1,
            action: { type: 'restoreTrack', payload },
            inverseAction: null,
        };
    }

    afterEach(() => {
        sessionStorage.removeItem(UNDO_SESSION_KEY);
    });

    async function hydrate(payload: unknown) {
        vi.resetModules();
        sessionStorage.setItem(
            UNDO_SESSION_KEY,
            JSON.stringify({
                past: [storedEntry(payload)],
                future: [],
                projectId: 'legacy-project',
                witness: 'legacy-root',
            })
        );
        const { hydrateUndoStoreFromSession, undoStore } = await import('../undoStore');
        const { validateVersionedCommandArguments } = await import('../../useCases/versionedCommandArgumentKeys');
        hydrateUndoStoreFromSession([
            {
                actionType: 'restoreTrack',
                operationVersion: 1,
                role: 'forward',
                validateArguments: (value: unknown) => validateVersionedCommandArguments('restoreTrack', value),
            },
        ]);
        return undoStore.value;
    }

    it('hydrates a persisted entry whose routing patches predate midiOutputTrackId', async () => {
        const hydrated = await hydrate(legacyPayload);

        expect(hydrated?.past.map((entry) => entry.id)).toEqual(['legacy-restore-track']);
    });

    it('still refuses a supplied non-nullable MIDI output value during hydration', async () => {
        const hydrated = await hydrate({
            ...legacyPayload,
            routingPatches: [
                {
                    ...routingPatch,
                    replacement: { ...routingPatch.replacement, midiOutputTrackId: 42 },
                },
            ],
        });

        expect(hydrated).toEqual({ past: [], future: [] });
    });
});

async function loadSubject() {
    vi.resetModules();
    const createUndoEntryModule = await import('../../useCases/createUndoEntry');
    const createCallbackUndoEntryModule = await import('../../useCases/createCallbackUndoEntry');
    const { validateVersionedCommandArguments } = await import('../../useCases/versionedCommandArgumentKeys');
    const undoStoreModule = await import('../undoStore');
    const { clearUndoHistory } = await import('../clearUndoHistory');
    undoStoreModule.hydrateUndoStoreFromSession(
        SUPPORTED_SESSION_ACTION_TYPES.map((actionType) => ({
            actionType,
            operationVersion: 1,
            role: 'forward' as const,
            validateArguments: (payload: unknown) => validateVersionedCommandArguments(actionType, payload),
        }))
    );
    return {
        createUndoEntry: createUndoEntryModule.createUndoEntry,
        createCallbackUndoEntry: createCallbackUndoEntryModule.createCallbackUndoEntry,
        pushUndo: undoStoreModule.pushUndo,
        undoStore: undoStoreModule.undoStore,
        reconcileUndoStoreForProject: undoStoreModule.reconcileUndoStoreForProject,
        clearUndoHistory,
    };
}

function flushPersistence(): Promise<void> {
    return new Promise((resolve) => queueMicrotask(resolve));
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePersistedUndoState(raw: string | null): Record<string, unknown> {
    expect(raw).not.toBeNull();
    if (raw === null) {
        throw new Error('Expected undo session state to persist');
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
        throw new Error('Expected persisted undo state to be an object');
    }
    return parsed;
}

function persistedEntryLabels(stack: unknown): string[] {
    if (!Array.isArray(stack)) {
        throw new TypeError('Expected a persisted undo stack to be an array');
    }
    const entries: unknown[] = stack;
    return entries.map((entry) => {
        if (!isRecord(entry) || typeof entry.label !== 'string') {
            throw new TypeError('Expected a persisted undo entry to carry a label');
        }
        return entry.label;
    });
}

/**
 * Storage that refuses only what exceeds its quota, so the write lands exactly
 * when the mirror has shrunk enough to fit.
 */
function stubQuotaLimitedSessionStorage() {
    const originalSetItem = Storage.prototype.setItem;
    return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
        this: Storage,
        key: string,
        value: string
    ): undefined {
        if (key === UNDO_SESSION_KEY && value.length > MIRROR_QUOTA_BYTES) {
            throw new DOMException('quota exceeded', 'QuotaExceededError');
        }
        originalSetItem.call(this, key, value);
        return undefined;
    });
}

describe('undoStore / pushUndo', () => {
    // The first load of the Arrangement graph can outlast a case limit on a busy machine.
    beforeAll(async () => {
        await import('#/modules/Arrangement/useCases');
    }, 180_000);

    beforeEach(() => {
        sessionStorage.removeItem(UNDO_SESSION_KEY);
    });

    afterEach(async () => {
        await flushPersistence();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
    });

    it.each([
        { forward: 'Hz', inverse: undefined, redo: 'Hz', accepted: false },
        { forward: 'Hz', inverse: 'ms', redo: 'Hz', accepted: false },
        { forward: 'Hz', inverse: 'Hz', redo: undefined, accepted: false },
        { forward: 'Hz', inverse: 'Hz', redo: 'ms', accepted: false },
        { forward: undefined, inverse: 'Hz', redo: undefined, accepted: false },
        { forward: undefined, inverse: undefined, redo: 'Hz', accepted: false },
        { forward: undefined, inverse: undefined, redo: undefined, accepted: true },
        { forward: 'Hz', inverse: 'Hz', redo: 'Hz', accepted: true },
    ] as const)(
        'hydrates device units $forward / $inverse / $redo through the registered owner: $accepted',
        async ({ forward, inverse, redo, accepted }) => {
            const { getArrangementHandlers } = await import('#/modules/Arrangement/useCases');
            const { clearHandlerRegistry, registerHandlerMap } = await import('../handlerRegistry');
            const { getExecutableCommandRegistration } =
                await import('../../useCases/getExecutableCommandRegistration');
            const subject = await import('../undoStore');
            clearHandlerRegistry();
            registerHandlerMap(getArrangementHandlers());
            const registration = getExecutableCommandRegistration('setDeviceParameter');
            const entry = {
                id: 'device-unit-entry',
                kind: 'action',
                label: 'Set EQ frequency',
                timestamp: 1,
                source: 'ai',
                action: {
                    type: 'setDeviceParameter',
                    payload: { deviceId: 'eq', paramId: 'eq-mid-freq', value: 2400, valueUnit: forward },
                },
                inverseAction: {
                    type: 'setDeviceParameter',
                    payload: { deviceId: 'eq', paramId: 'eq-mid-freq', value: 1000, valueUnit: inverse },
                },
                redoAction: {
                    type: 'setDeviceParameter',
                    payload: { deviceId: 'eq', paramId: 'eq-mid-freq', value: 2400, valueUnit: redo },
                },
            };
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify({ past: [entry], future: [entry] }));

            subject.hydrateUndoStoreFromSession([
                {
                    actionType: registration.actionType,
                    operationVersion: registration.operationVersion,
                    role: 'forward',
                    validateArguments: registration.runtimeSchema.validate,
                    validateEntry: registration.sessionEntryValidator,
                },
            ]);

            clearHandlerRegistry();
            expect(subject.undoStore.value).toEqual({
                past: accepted ? [entry] : [],
                future: accepted ? [entry] : [],
            });
        }
    );

    it.each([
        { replayLeg: 'inverseAction', valueUnit: undefined },
        { replayLeg: 'redoAction', valueUnit: undefined },
        { replayLeg: 'inverseAction', valueUnit: 'Hz' },
        { replayLeg: 'redoAction', valueUnit: 'Hz' },
    ] as const)(
        'rejects a different operation in $replayLeg for a persisted device edit with unit $valueUnit',
        async ({ replayLeg, valueUnit }) => {
            const { getArrangementHandlers } = await import('#/modules/Arrangement/useCases');
            const { clearHandlerRegistry, registerHandlerMap } = await import('../handlerRegistry');
            const { getExecutableCommandRegistration } =
                await import('../../useCases/getExecutableCommandRegistration');
            const subject = await import('../undoStore');
            clearHandlerRegistry();
            registerHandlerMap(getArrangementHandlers());
            const parameterRegistration = getExecutableCommandRegistration('setDeviceParameter');
            const gainRegistration = getExecutableCommandRegistration('setTrackGain');
            const parameterAction = {
                type: 'setDeviceParameter',
                payload: { deviceId: 'eq', paramId: 'eq-mid-freq', value: 2400, valueUnit },
            };
            const gainAction = {
                type: 'setTrackGain',
                payload: { trackId: 'track-vocal', gain: 0.5, expectedGain: 0.8 },
            };
            expect(gainRegistration.runtimeSchema.validate(gainAction.payload)).toBe(true);
            const entry = {
                id: 'device-cross-operation-entry',
                kind: 'action',
                label: 'Set EQ frequency',
                timestamp: 1,
                source: 'ai',
                actionOperationVersion: parameterRegistration.operationVersion,
                inverseActionOperationVersion:
                    replayLeg === 'inverseAction'
                        ? gainRegistration.operationVersion
                        : parameterRegistration.operationVersion,
                redoActionOperationVersion:
                    replayLeg === 'redoAction'
                        ? gainRegistration.operationVersion
                        : parameterRegistration.operationVersion,
                action: parameterAction,
                inverseAction: replayLeg === 'inverseAction' ? gainAction : parameterAction,
                redoAction: replayLeg === 'redoAction' ? gainAction : parameterAction,
            };
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify({ past: [entry], future: [entry] }));

            subject.hydrateUndoStoreFromSession(
                [parameterRegistration, gainRegistration].map((registration) => ({
                    actionType: registration.actionType,
                    operationVersion: registration.operationVersion,
                    role: 'forward' as const,
                    validateArguments: registration.runtimeSchema.validate,
                    validateEntry: registration.sessionEntryValidator,
                }))
            );

            clearHandlerRegistry();
            expect(subject.undoStore.value).toEqual({ past: [], future: [] });
        }
    );

    it('rejects internal replay actions as persisted forward entries', async () => {
        const undoStoreModule = await import('../undoStore');
        const { getInternalUndoSessionReplayContracts } =
            await import('../../useCases/getInternalUndoSessionReplayContracts');
        const restoreAction = {
            type: 'restoreMidiClipNotes',
            payload: {
                clipId: 'clip-midi',
                notes: [],
                expectedNotes: [],
                noteTransformReplayGuard: {
                    trackId: 'track-midi',
                    expectedTrackFrozen: false,
                    expectedClipLocked: false,
                },
            },
        };
        sessionStorage.setItem(
            UNDO_SESSION_KEY,
            JSON.stringify({
                past: [
                    {
                        id: 'internal-forward',
                        kind: 'action',
                        label: 'Internal forward',
                        action: restoreAction,
                        inverseAction: null,
                        timestamp: 1,
                        source: 'ai',
                        actionOperationVersion: 1,
                    },
                ],
                future: [],
            })
        );

        undoStoreModule.hydrateUndoStoreFromSession(getInternalUndoSessionReplayContracts());

        expect(undoStoreModule.undoStore.value).toEqual({ past: [], future: [] });
    });

    it('rejects an internal inverse unless its forward contract validates the whole entry', async () => {
        const undoStoreModule = await import('../undoStore');
        const { getInternalUndoSessionReplayContracts } =
            await import('../../useCases/getInternalUndoSessionReplayContracts');
        const { validateVersionedCommandArguments } = await import('../../useCases/versionedCommandArgumentKeys');
        const restoreAction = {
            type: 'restoreMidiClipNotes',
            payload: {
                clipId: 'clip-midi',
                notes: [],
                expectedNotes: [],
                noteTransformReplayGuard: {
                    trackId: 'track-midi',
                    expectedTrackFrozen: false,
                    expectedClipLocked: false,
                },
            },
        };
        sessionStorage.setItem(
            UNDO_SESSION_KEY,
            JSON.stringify({
                past: [
                    {
                        id: 'unrelated-internal-inverse',
                        kind: 'action',
                        label: 'Unrelated internal inverse',
                        action: { type: 'setTempo', payload: { bpm: 120 } },
                        inverseAction: restoreAction,
                        timestamp: 1,
                        source: 'ai',
                        actionOperationVersion: 1,
                        inverseActionOperationVersion: 1,
                    },
                ],
                future: [],
            })
        );

        undoStoreModule.hydrateUndoStoreFromSession([
            {
                actionType: 'setTempo',
                operationVersion: 1,
                role: 'forward',
                validateArguments: (payload: unknown) => validateVersionedCommandArguments('setTempo', payload),
            },
            ...getInternalUndoSessionReplayContracts(),
        ]);

        expect(undoStoreModule.undoStore.value).toEqual({ past: [], future: [] });
    });

    it('omits a malformed addNotes replay pair from the session mirror before reload', async () => {
        const undoStoreModule = await import('../undoStore');
        const { registerHandlerMap } = await import('../handlerRegistry');
        const { getExecutableCommandRegistration } = await import('../../useCases/getExecutableCommandRegistration');
        const { getInternalUndoSessionReplayContracts } =
            await import('../../useCases/getInternalUndoSessionReplayContracts');
        registerHandlerMap(getMidiNoteTransformHandlers());
        const registration = getExecutableCommandRegistration('addNotes');
        undoStoreModule.hydrateUndoStoreFromSession([
            {
                actionType: registration.actionType,
                operationVersion: registration.operationVersion,
                role: 'forward',
                validateArguments: registration.runtimeSchema.validate,
                validateEntry: registration.sessionEntryValidator,
            },
            ...getInternalUndoSessionReplayContracts(),
        ]);
        const baseNotes = [{ id: 'base', pitch: 48, startBeat: 0, duration: 1, velocity: 80 }];
        const duplicateNotes = [
            { id: 'note-duplicate', pitch: 60, startBeat: 1, duration: 1, velocity: 100, probability: 100 },
            { id: 'note-duplicate', pitch: 64, startBeat: 2, duration: 1, velocity: 96, probability: 100 },
        ];
        const expectedNotes = [...baseNotes, ...duplicateNotes];
        undoStoreModule.undoStore.set({
            past: [
                {
                    id: 'undo-malformed-add-notes',
                    kind: 'action',
                    label: 'Add MIDI notes',
                    action: { type: 'addNotes', payload: { clipId: 'clip-midi', notes: duplicateNotes } },
                    inverseAction: {
                        type: 'restoreMidiClipNotes',
                        payload: {
                            clipId: 'clip-midi',
                            notes: baseNotes,
                            expectedNotes,
                            notesBucketPresent: true,
                            expectedNotesBucketPresent: true,
                            noteTransformReplayGuard: {
                                trackId: 'track-midi',
                                expectedTrackFrozen: false,
                                expectedClipLocked: false,
                            },
                        },
                    },
                    redoAction: {
                        type: 'restoreMidiClipNotes',
                        payload: {
                            clipId: 'clip-midi',
                            notes: expectedNotes,
                            expectedNotes: baseNotes,
                            notesBucketPresent: true,
                            expectedNotesBucketPresent: true,
                            noteTransformReplayGuard: {
                                trackId: 'track-midi',
                                expectedTrackFrozen: false,
                                expectedClipLocked: false,
                            },
                        },
                    },
                    timestamp: 1,
                    source: 'ai',
                },
            ],
            future: [],
        });

        await flushPersistence();

        const persisted = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        expect(persisted.past).toEqual([]);
    });

    it('omits an entire reachable group when one member cannot be serialized', async () => {
        const { createUndoEntry, undoStore } = await loadSubject();
        const older = createUndoEntry(
            'older',
            { type: 'setTempo', payload: { bpm: 120 } },
            { type: 'setTempo', payload: { bpm: 110 } }
        );
        const validGroupMember = createUndoEntry(
            'valid group member',
            { type: 'setTempo', payload: { bpm: 130 } },
            { type: 'setTempo', payload: { bpm: 120 } }
        );
        validGroupMember.groupId = 'partly-serializable-group';
        const unsupportedGroupMember = createUndoEntry(
            'unsupported group member',
            { type: 'addTrack', payload: { id: 'track-new', name: 'New', kind: 'midi' } },
            null
        );
        unsupportedGroupMember.groupId = 'partly-serializable-group';

        undoStore.set({ past: [older, validGroupMember, unsupportedGroupMember], future: [] });
        await flushPersistence();

        const persisted = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        expect(persisted.past).toEqual([]);
    });

    it('omits an entire past group when the group crosses the remaining session limit', async () => {
        const { createUndoEntry, undoStore } = await loadSubject();
        const createEntry = (label: string) =>
            createUndoEntry(
                label,
                { type: 'setTempo', payload: { bpm: 120 } },
                { type: 'setTempo', payload: { bpm: 110 } }
            );
        const group = [createEntry('past-group-first'), createEntry('past-group-second')];
        for (const entry of group) {
            entry.groupId = 'past-limit-group';
        }
        const nearestEntries = Array.from({ length: 99 }, (_, index) => createEntry(`past-nearest-${index}`));

        undoStore.set({ past: [...group, ...nearestEntries], future: [] });
        await flushPersistence();

        const persisted = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        expect(persistedEntryLabels(persisted.past)).toEqual(nearestEntries.map((entry) => entry.label));
    });

    it('omits an entire future group when the group exceeds the remaining session limit', async () => {
        const { createUndoEntry, undoStore } = await loadSubject();
        const createEntry = (label: string) =>
            createUndoEntry(
                label,
                { type: 'setTempo', payload: { bpm: 120 } },
                { type: 'setTempo', payload: { bpm: 110 } }
            );
        const nearestEntries = Array.from({ length: 99 }, (_, index) => createEntry(`future-nearest-${index}`));
        const group = [createEntry('future-group-first'), createEntry('future-group-second')];
        for (const entry of group) {
            entry.groupId = 'future-limit-group';
        }

        undoStore.set({ past: [], future: [...nearestEntries, ...group] });
        await flushPersistence();

        const persisted = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        expect(persistedEntryLabels(persisted.future)).toEqual(nearestEntries.map((entry) => entry.label));
    });

    it('rejects an entire reachable stored group when one member cannot hydrate', async () => {
        sessionStorage.setItem(
            UNDO_SESSION_KEY,
            JSON.stringify({
                past: [
                    {
                        id: 'invalid-group-member',
                        kind: 'action',
                        label: 'Invalid group member',
                        action: { type: 'setTempo', payload: { bpm: 'invalid' } },
                        inverseAction: { type: 'setTempo', payload: { bpm: 110 } },
                        timestamp: 1,
                        source: 'ai',
                        groupId: 'partly-hydratable-group',
                        actionOperationVersion: 1,
                        inverseActionOperationVersion: 1,
                    },
                    {
                        id: 'valid-group-member',
                        kind: 'action',
                        label: 'Valid group member',
                        action: { type: 'setTempo', payload: { bpm: 130 } },
                        inverseAction: { type: 'setTempo', payload: { bpm: 120 } },
                        timestamp: 2,
                        source: 'ai',
                        groupId: 'partly-hydratable-group',
                        actionOperationVersion: 1,
                        inverseActionOperationVersion: 1,
                    },
                ],
                future: [],
            })
        );

        const reloaded = await loadSubject();

        expect(reloaded.undoStore.value?.past).toEqual([]);
    });

    it('should append an entry to past and clear future', async () => {
        const { createUndoEntry, pushUndo, undoStore } = await loadSubject();
        const alpha = createUndoEntry(
            'one',
            { type: 'setTempo', payload: { bpm: 120 } },
            { type: 'setTempo', payload: { bpm: 100 } }
        );
        const b = createUndoEntry('two', { type: 'stopPlayback' }, { type: 'togglePlayback' });
        undoStore.set({ past: [alpha], future: [b] });

        const next = createUndoEntry('three', { type: 'toggleMetronome' }, { type: 'toggleMetronome' });
        pushUndo(next);

        expect(undoStore.value?.past).toEqual([alpha, next]);
        expect(undoStore.value?.future).toEqual([]);
    });

    it('should not mutate when store value is null', async () => {
        const { createUndoEntry, pushUndo, undoStore } = await loadSubject();
        undoStore.set(null);
        const entry = createUndoEntry('x', { type: 'setTempo', payload: { bpm: 1 } }, null);
        pushUndo(entry);
        expect(undoStore.value).toBeNull();
    });

    it('should persist action stacks to sessionStorage when state updates', async () => {
        const { createUndoEntry, pushUndo } = await loadSubject();
        const redoAction = {
            type: 'replayGeneratedMidi' as const,
            payload: {
                operation: {
                    kind: 'replace-notes' as const,
                    trackId: 'track-1',
                    clip: {
                        id: 'clip-1',
                        trackId: 'track-1',
                        name: 'Lead',
                        startBeat: 0,
                        endBeat: 4,
                        type: 'midi' as const,
                    },
                    expectedNotes: [],
                    replacementNotes: [{ id: 'generated-note', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }],
                },
            },
        };
        const entry = createUndoEntry(
            'persist',
            { type: 'setMasterGain', payload: { gain: 0.5 } },
            {
                type: 'setMasterGain',
                payload: { gain: 1 },
            },
            'ai',
            redoAction
        );
        pushUndo(entry);

        // Persistence writes are coalesced onto a microtask flush.
        await flushPersistence();

        const parsed = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        if (!Array.isArray(parsed.past) || !Array.isArray(parsed.future)) {
            throw new TypeError('Expected persisted undo stacks to be arrays');
        }
        expect(parsed.future).toEqual([]);
        expect(parsed.past).toHaveLength(1);
        expect(parsed.past[0]).toMatchObject({
            id: entry.id,
            label: 'persist',
            kind: 'action',
            redoAction,
            actionOperationVersion: 1,
            inverseActionOperationVersion: 1,
            redoActionOperationVersion: 1,
        });

        const reloaded = await loadSubject();
        expect(reloaded.undoStore.value?.past[0]).toMatchObject({
            redoAction,
        });
    });

    it('keeps a valid forward origin and drops an unknown one on both mirror edges', async () => {
        const { createUndoEntry, undoStore } = await loadSubject();
        const valid = createUndoEntry('Reverted trim', { type: 'togglePlayback' }, { type: 'togglePlayback' });
        valid.forwardOrigin = 'revert';
        const invalid = createUndoEntry('Unknown origin', { type: 'togglePlayback' }, { type: 'togglePlayback' });
        Reflect.set(invalid, 'forwardOrigin', 'future');
        undoStore.set({ past: [invalid, valid], future: [] });

        await flushPersistence();

        const parsed = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        expect(parsed.past).toEqual([expect.objectContaining({ id: valid.id, forwardOrigin: 'revert' })]);
        expect(parsed.future).toEqual([]);
        const reloaded = await loadSubject();
        expect(reloaded.undoStore.value?.past).toEqual([
            expect.objectContaining({ id: valid.id, forwardOrigin: 'revert' }),
        ]);
        expect(reloaded.undoStore.value?.future).toEqual([]);
    });

    it('persists a guarded selectTake undo entry and rehydrates it (#4072)', async () => {
        const { createUndoEntry, pushUndo } = await loadSubject();
        const action = {
            type: 'selectTake' as const,
            payload: { trackId: 'track-1', takeId: 'take-b', expectedSelectedTakeId: 'take-a' },
        };
        const inverseAction = {
            type: 'selectTake' as const,
            payload: { trackId: 'track-1', takeId: 'take-a', expectedSelectedTakeId: 'take-b' },
        };
        const redoAction = {
            type: 'selectTake' as const,
            payload: { trackId: 'track-1', takeId: 'take-b', expectedSelectedTakeId: 'take-a' },
        };
        const entry = createUndoEntry('Select take', action, inverseAction, 'manual', redoAction);
        pushUndo(entry);

        // Persistence writes are coalesced onto a microtask flush.
        await flushPersistence();

        const parsed = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        expect(persistedEntryLabels(parsed.past)).toEqual(['Select take']);

        // A fresh load hydrates only what the current argument contracts still
        // accept, so the entry surviving this round trip proves the generated
        // selectTake schema accepts its guarded forward, inverse, and redo
        // payloads.
        const reloaded = await loadSubject();
        expect(reloaded.undoStore.value?.past).toHaveLength(1);
        expect(reloaded.undoStore.value?.past[0]).toMatchObject({
            label: 'Select take',
            action,
            inverseAction,
            redoAction,
        });
    });

    it('should hydrate valid action entries and default legacy missing kind to action', async () => {
        const legacyEntry = {
            id: 'undo-legacy',
            label: 'Legacy tempo',
            action: { type: 'setTempo', payload: { bpm: 128 } },
            inverseAction: { type: 'setTempo', payload: { bpm: 120 } },
            timestamp: 1000,
            source: 'manual',
        };
        const futureEntry = {
            id: 'undo-future',
            kind: 'action',
            label: 'Future gain',
            action: { type: 'setMasterGain', payload: { gain: 0.4 } },
            inverseAction: null,
            timestamp: 1001,
            source: 'ai',
            groupId: 'group-1',
            groupLabel: 'Group one',
        };
        sessionStorage.setItem(
            UNDO_SESSION_KEY,
            JSON.stringify({
                past: [legacyEntry],
                future: [futureEntry],
            })
        );

        const { undoStore } = await loadSubject();

        expect(undoStore.value).toEqual({
            past: [{ ...legacyEntry, kind: 'action' }],
            future: [futureEntry],
        });
    });

    it('should drop malformed stored undo entries before hydration', async () => {
        const validEntry = {
            id: 'undo-valid',
            kind: 'action',
            label: 'Valid playback',
            action: { type: 'togglePlayback' },
            inverseAction: { type: 'togglePlayback' },
            timestamp: 2000,
            source: 'voice',
        };
        const invalidEntries = [
            {
                id: 'undo-callback',
                kind: 'callback',
                label: 'Callback',
                timestamp: 2001,
                source: 'manual',
                undo: 'not-a-function',
                redo: 'not-a-function',
            },
            {
                id: 'undo-missing-label',
                kind: 'action',
                action: { type: 'stopPlayback' },
                inverseAction: null,
                timestamp: 2002,
                source: 'manual',
            },
            {
                id: 'undo-bad-action',
                kind: 'action',
                label: 'Bad action',
                action: { payload: { bpm: 120 } },
                inverseAction: null,
                timestamp: 2003,
                source: 'manual',
            },
            {
                id: 'undo-bad-inverse',
                kind: 'action',
                label: 'Bad inverse',
                action: { type: 'setTempo', payload: { bpm: 120 } },
                inverseAction: { payload: { bpm: 100 } },
                timestamp: 2004,
                source: 'manual',
            },
            {
                id: 'undo-bad-redo',
                kind: 'action',
                label: 'Bad redo',
                action: { type: 'setTempo', payload: { bpm: 120 } },
                inverseAction: { type: 'setTempo', payload: { bpm: 100 } },
                redoAction: { payload: { bpm: 120 } },
                timestamp: 2004,
                source: 'manual',
            },
            {
                id: 'undo-bad-source',
                kind: 'action',
                label: 'Bad source',
                action: { type: 'stopPlayback' },
                inverseAction: null,
                timestamp: 2005,
                source: 'unknown',
            },
            {
                id: 'undo-bad-group',
                kind: 'action',
                label: 'Bad group',
                action: { type: 'stopPlayback' },
                inverseAction: null,
                timestamp: 2006,
                source: 'manual',
                groupId: 10,
            },
            {
                id: 'undo-dso-snapshot',
                kind: 'action',
                label: 'Retired snapshot action',
                action: { type: 'restoreDsoSnapshot', payload: { bundle: {} } },
                inverseAction: { type: 'restoreDsoSnapshot', payload: { bundle: {} } },
                timestamp: 2007,
                source: 'ai',
            },
            {
                id: 'undo-unknown-retired-action',
                kind: 'action',
                label: 'Unknown retired action',
                action: { type: 'retiredFutureAction', payload: { value: 1 } },
                inverseAction: { type: 'retiredFutureAction', payload: { value: 0 } },
                timestamp: 2008,
                source: 'ai',
            },
            {
                id: 'undo-stale-operation-version',
                kind: 'action',
                label: 'Stale tempo action',
                action: { type: 'setTempo', payload: { bpm: 128 } },
                actionOperationVersion: 2,
                inverseAction: { type: 'setTempo', payload: { bpm: 120 } },
                inverseActionOperationVersion: 2,
                timestamp: 2009,
                source: 'ai',
            },
            {
                id: 'undo-unknown-forward-origin',
                kind: 'action',
                label: 'Unknown forward origin',
                action: { type: 'togglePlayback' },
                inverseAction: { type: 'togglePlayback' },
                forwardOrigin: 'future',
                timestamp: 2010,
                source: 'manual',
            },
        ];
        sessionStorage.setItem(
            UNDO_SESSION_KEY,
            JSON.stringify({
                // The valid entry is the newest, because a rejected entry also
                // drops every entry older than it.
                past: [...invalidEntries, validEntry],
                future: invalidEntries,
            })
        );

        const { undoStore } = await loadSubject();

        expect(undoStore.value).toEqual({
            past: [validEntry],
            future: [],
        });
    });

    it('should never serve a mirror left behind by a refused persistence write', async () => {
        const { createUndoEntry, pushUndo } = await loadSubject();
        pushUndo(
            createUndoEntry(
                'first',
                { type: 'setTempo', payload: { bpm: 120 } },
                { type: 'setTempo', payload: { bpm: 110 } }
            )
        );
        await flushPersistence();
        expect(sessionStorage.getItem(UNDO_SESSION_KEY)).not.toBeNull();

        // `setItem` throws before it mutates, so the smaller first write
        // survives in storage while the live stack has moved on.
        const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation((key: string): undefined => {
            if (key === UNDO_SESSION_KEY) {
                throw new DOMException('quota exceeded', 'QuotaExceededError');
            }
            return undefined;
        });
        try {
            pushUndo(
                createUndoEntry(
                    'second',
                    { type: 'setMasterGain', payload: { gain: 0.5 } },
                    { type: 'setMasterGain', payload: { gain: 1 } }
                )
            );
            await flushPersistence();
        } finally {
            setItem.mockRestore();
        }

        const reloaded = await loadSubject();
        expect(reloaded.undoStore.value).toEqual({ past: [], future: [] });
    });

    it('should shrink a refused mirror until it fits and keep the entries nearest the present', async () => {
        const { createUndoEntry, pushUndo } = await loadSubject();
        const setItem = stubQuotaLimitedSessionStorage();
        const pushedLabels = Array.from({ length: OVERSIZED_STACK_ENTRY_COUNT }, (_, index) => `entry-${index}`);
        try {
            for (const label of pushedLabels) {
                pushUndo(
                    createUndoEntry(
                        label,
                        { type: 'setTempo', payload: { bpm: 120 } },
                        { type: 'setTempo', payload: { bpm: 110 } }
                    )
                );
            }
            await flushPersistence();
        } finally {
            setItem.mockRestore();
        }

        const parsed = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        const survivingLabels = persistedEntryLabels(parsed.past);
        expect(survivingLabels.length).toBeGreaterThan(0);
        expect(survivingLabels.length).toBeLessThan(pushedLabels.length);
        // Undo pops the tail of `past`, so the entries a shrunken mirror keeps
        // are the newest ones, with the older tail dropped.
        expect(survivingLabels).toEqual(pushedLabels.slice(-survivingLabels.length));
        expect(persistedEntryLabels(parsed.future)).toEqual([]);

        const reloaded = await loadSubject();
        expect(reloaded.undoStore.value?.past.map((entry) => entry.label)).toEqual(survivingLabels);
    });

    it('should keep the nearest redo entries when a refused mirror shrinks a populated future', async () => {
        const { createUndoEntry, undoStore } = await loadSubject();
        const setItem = stubQuotaLimitedSessionStorage();
        const buildStack = (prefix: string) =>
            Array.from({ length: OVERSIZED_STACK_ENTRY_COUNT }, (_, index) =>
                createUndoEntry(
                    `${prefix}-${index}`,
                    { type: 'setTempo', payload: { bpm: 120 } },
                    { type: 'setTempo', payload: { bpm: 110 } }
                )
            );
        // `past` runs oldest first; `future` runs nearest first, the order undo
        // leaves behind when it prepends each entry it undoes.
        const pastEntries = buildStack('edit');
        const futureEntries = buildStack('redo');
        try {
            undoStore.set({ past: pastEntries, future: futureEntries });
            await flushPersistence();
        } finally {
            setItem.mockRestore();
        }

        const parsed = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        const survivingRedoLabels = persistedEntryLabels(parsed.future);
        expect(survivingRedoLabels.length).toBeGreaterThan(0);
        expect(survivingRedoLabels.length).toBeLessThan(futureEntries.length);
        // Redo takes the head of `future`, so a shrunken mirror keeps the
        // entries the next session redoes first and drops the far tail.
        expect(survivingRedoLabels).toEqual(
            futureEntries.slice(0, survivingRedoLabels.length).map((entry) => entry.label)
        );

        const survivingPastLabels = persistedEntryLabels(parsed.past);
        expect(survivingPastLabels).toEqual(pastEntries.slice(-survivingPastLabels.length).map((entry) => entry.label));

        const reloadedFromShrunkenMirror = await loadSubject();
        expect(reloadedFromShrunkenMirror.undoStore.value?.future.map((entry) => entry.label)).toEqual(
            survivingRedoLabels
        );
        expect(reloadedFromShrunkenMirror.undoStore.value?.past.map((entry) => entry.label)).toEqual(
            survivingPastLabels
        );
    });

    it('should drop a hydrated entry whose arguments fail the current contract and every entry behind it', async () => {
        const staleArgumentsEntry = {
            id: 'undo-stale-arguments',
            kind: 'action',
            label: 'Stale gain',
            action: { type: 'setMasterGain', payload: { gain: 'loud' } },
            inverseAction: { type: 'setMasterGain', payload: { gain: 1 } },
            timestamp: 3001,
            source: 'manual',
        };
        const reachablePastEntry = {
            id: 'undo-reachable-past',
            kind: 'action',
            label: 'Reachable tempo',
            action: { type: 'setTempo', payload: { bpm: 128 } },
            inverseAction: { type: 'setTempo', payload: { bpm: 120 } },
            timestamp: 3002,
            source: 'manual',
        };
        const olderPastEntry = { ...reachablePastEntry, id: 'undo-older-past', timestamp: 3000 };
        const reachableFutureEntry = { ...reachablePastEntry, id: 'undo-reachable-future', timestamp: 3003 };
        const strandedFutureEntry = { ...reachablePastEntry, id: 'undo-stranded-future', timestamp: 3004 };
        sessionStorage.setItem(
            UNDO_SESSION_KEY,
            JSON.stringify({
                // `past` runs oldest first; `future` runs nearest first.
                past: [olderPastEntry, staleArgumentsEntry, reachablePastEntry],
                future: [reachableFutureEntry, staleArgumentsEntry, strandedFutureEntry],
            })
        );

        const { undoStore } = await loadSubject();

        expect(undoStore.value).toEqual({
            past: [reachablePastEntry],
            future: [reachableFutureEntry],
        });
    });

    it('should hydrate empty stacks from invalid stored session shapes', async () => {
        const invalidStoredValues = [
            'not-json',
            JSON.stringify(null),
            JSON.stringify([]),
            JSON.stringify({ past: {}, future: [] }),
            JSON.stringify({ past: [], future: 'bad' }),
        ];

        for (const storedValue of invalidStoredValues) {
            sessionStorage.setItem(UNDO_SESSION_KEY, storedValue);
            const { undoStore } = await loadSubject();
            expect(undoStore.value).toEqual({ past: [], future: [] });
        }
    });
});

describe('undoStore / reconcileUndoStoreForProject (#3331)', () => {
    beforeEach(() => {
        sessionStorage.removeItem(UNDO_SESSION_KEY);
    });

    afterEach(async () => {
        await flushPersistence();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
    });

    it('round-trips the project identity and document witness the mirror was written against', async () => {
        const { createUndoEntry, pushUndo } = await loadSubject();
        pushUndo(
            createUndoEntry(
                'tagged',
                { type: 'setTempo', payload: { bpm: 120 } },
                { type: 'setTempo', payload: { bpm: 110 } }
            )
        );
        await flushPersistence();

        // No `reconcileUndoStoreForProject` call has happened yet in this
        // session, so the flush persisted no owner — the mirror should carry
        // no `projectId` or `witness` at all.
        const untaggedRaw = sessionStorage.getItem(UNDO_SESSION_KEY);
        expect(untaggedRaw).not.toBeNull();
        const untagged = parsePersistedUndoState(untaggedRaw);
        expect(untagged).not.toHaveProperty('projectId');
        expect(untagged).not.toHaveProperty('witness');

        const { reconcileUndoStoreForProject, pushUndo: pushUndoAgain } = await loadSubject();
        // Reconciling against the project this session's mirror was untagged
        // for is a mismatch (no recorded owner), so the hydrated entry above is
        // dropped and the live stacks start tagged to 'project-a' from here on.
        reconcileUndoStoreForProject('project-a', () => 'witness-a');
        pushUndoAgain(
            createUndoEntry(
                'project-a-edit',
                { type: 'setTempo', payload: { bpm: 130 } },
                { type: 'setTempo', payload: { bpm: 120 } }
            )
        );
        await flushPersistence();

        const taggedRaw = sessionStorage.getItem(UNDO_SESSION_KEY);
        const parsed = parsePersistedUndoState(taggedRaw);
        expect(parsed.projectId).toBe('project-a');
        expect(parsed.witness).toBe('witness-a');
        expect(persistedEntryLabels(parsed.past)).toEqual(['project-a-edit']);

        // Hydrating a fresh session from that tagged mirror recovers the
        // stacks, and reconciling against the same identity keeps them.
        const reloaded = await loadSubject();
        expect(reloaded.undoStore.value?.past.map((entry) => entry.label)).toEqual(['project-a-edit']);
        reloaded.reconcileUndoStoreForProject('project-a', () => 'witness-a');
        expect(reloaded.undoStore.value?.past.map((entry) => entry.label)).toEqual(['project-a-edit']);
    });

    it('clears stacks hydrated from a mirror with no recorded identity', async () => {
        const untaggedEntry = {
            id: 'undo-untagged',
            kind: 'action',
            label: 'Untagged edit',
            action: { type: 'setTempo', payload: { bpm: 128 } },
            inverseAction: { type: 'setTempo', payload: { bpm: 120 } },
            timestamp: 4000,
            source: 'manual',
        };
        // Backward-compatible shape: a mirror written before identity tagging
        // existed carries no `projectId` or `witness` key at all.
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify({ past: [untaggedEntry], future: [] }));

        const { undoStore, reconcileUndoStoreForProject } = await loadSubject();
        // Hydration itself still loads whatever entries validate; identity only
        // gates what the boot-restore reconciliation keeps.
        expect(undoStore.value?.past).toEqual([untaggedEntry]);

        reconcileUndoStoreForProject('any-project', () => 'any-witness');

        expect(undoStore.value).toEqual({ past: [], future: [] });
    });

    it('keeps hydrated stacks when both the reconciled project id and document witness match the mirrored identity', async () => {
        const matchingEntry = {
            id: 'undo-matching',
            kind: 'action',
            label: 'Matching edit',
            action: { type: 'setTempo', payload: { bpm: 128 } },
            inverseAction: { type: 'setTempo', payload: { bpm: 120 } },
            timestamp: 5000,
            source: 'manual',
        };
        sessionStorage.setItem(
            UNDO_SESSION_KEY,
            JSON.stringify({ past: [matchingEntry], future: [], projectId: 'project-b', witness: 'witness-b' })
        );

        const { undoStore, reconcileUndoStoreForProject } = await loadSubject();
        expect(undoStore.value?.past).toEqual([matchingEntry]);

        reconcileUndoStoreForProject('project-b', () => 'witness-b');

        expect(undoStore.value?.past).toEqual([matchingEntry]);
    });

    it('clears hydrated stacks when the document witness differs even though the project id matches', async () => {
        const staleDocumentEntry = {
            id: 'undo-stale-document',
            kind: 'action',
            label: 'Stale document edit',
            action: { type: 'setTempo', payload: { bpm: 128 } },
            inverseAction: { type: 'setTempo', payload: { bpm: 120 } },
            timestamp: 6000,
            source: 'manual',
        };
        sessionStorage.setItem(
            UNDO_SESSION_KEY,
            JSON.stringify({
                past: [staleDocumentEntry],
                future: [],
                projectId: 'project-c',
                witness: 'witness-old',
            })
        );

        const { undoStore, reconcileUndoStoreForProject } = await loadSubject();
        expect(undoStore.value?.past).toEqual([staleDocumentEntry]);

        // Same project id as the mirror, but the reloaded document no longer
        // matches — a stale restore, or edits the mirror never captured.
        reconcileUndoStoreForProject('project-c', () => 'witness-new');

        expect(undoStore.value).toEqual({ past: [], future: [] });
    });

    it('clears the mirror owner on clearUndoHistory so the next flush, and the next reconcile, both treat the stacks as untagged', async () => {
        const { reconcileUndoStoreForProject, pushUndo, undoStore, clearUndoHistory, createUndoEntry } =
            await loadSubject();
        reconcileUndoStoreForProject('project-d', () => 'witness-d');
        pushUndo(
            createUndoEntry(
                'd-edit',
                { type: 'setTempo', payload: { bpm: 128 } },
                { type: 'setTempo', payload: { bpm: 120 } }
            )
        );
        await flushPersistence();

        const taggedRaw = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        expect(taggedRaw.projectId).toBe('project-d');
        expect(taggedRaw.witness).toBe('witness-d');

        // An in-session project transition (new project, template,
        // arrangement switch, branch switch) calls this: it drops the owner
        // alongside the stacks, per `Command/AGENTS.md`.
        clearUndoHistory();
        expect(undoStore.value).toEqual({ past: [], future: [] });
        await flushPersistence();

        const untaggedRaw = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        expect(untaggedRaw).not.toHaveProperty('projectId');
        expect(untaggedRaw).not.toHaveProperty('witness');

        // A fresh hydration from this untagged mirror, reconciled for the same
        // project id and witness, still mismatches (no recorded owner) and
        // clears again.
        const reloaded = await loadSubject();
        reloaded.reconcileUndoStoreForProject('project-d', () => 'witness-d');
        expect(reloaded.undoStore.value).toEqual({ past: [], future: [] });
    });
});

describe('undoStore / session mirror write truncates at the first unserializable entry (#3331)', () => {
    beforeEach(() => {
        sessionStorage.removeItem(UNDO_SESSION_KEY);
    });

    afterEach(async () => {
        await flushPersistence();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
    });

    it('drops a callback entry and everything behind it from the persisted past, instead of splicing an invisible hole', async () => {
        const { createUndoEntry, createCallbackUndoEntry, undoStore } = await loadSubject();
        // Oldest first: a move, then a callback-only slip (drags/slips/splits/
        // imports have no serializable inverse), then a mute nearest the
        // present. The buggy `flatMap` would splice the slip out and persist
        // `[move, mute]` as if they were adjacent — corrupting undo order,
        // because a later undo would invert `mute` and then `move`, silently
        // skipping the slip it never mirrored. The fix stops at the slip and
        // keeps only the unbroken run nearest the present.
        const move = createUndoEntry(
            'move',
            { type: 'setTempo', payload: { bpm: 120 } },
            { type: 'setTempo', payload: { bpm: 110 } }
        );
        const slip = createCallbackUndoEntry({ label: 'slip', undo: () => undefined, redo: () => undefined });
        const mute = createUndoEntry(
            'mute',
            { type: 'setMasterGain', payload: { gain: 0 } },
            { type: 'setMasterGain', payload: { gain: 1 } }
        );
        undoStore.set({ past: [move, slip, mute], future: [] });
        await flushPersistence();

        const parsed = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        expect(persistedEntryLabels(parsed.past)).toEqual(['mute']);

        // Live in-memory stacks are untouched by the mirror write: only the
        // persisted, next-boot-visible copy truncates.
        expect(undoStore.value?.past).toEqual([move, slip, mute]);
    });

    it('drops a callback entry and everything behind it from the persisted future', async () => {
        const { createUndoEntry, createCallbackUndoEntry, undoStore } = await loadSubject();
        // Nearest first: a redoable tempo change is reachable, then a
        // callback-only redo, then a further redoable gain change that the
        // callback strands.
        const redoNearest = createUndoEntry(
            'redo-nearest',
            { type: 'setTempo', payload: { bpm: 130 } },
            { type: 'setTempo', payload: { bpm: 120 } }
        );
        const redoCallback = createCallbackUndoEntry({
            label: 'redo-callback',
            undo: () => undefined,
            redo: () => undefined,
        });
        const redoStranded = createUndoEntry(
            'redo-stranded',
            { type: 'setMasterGain', payload: { gain: 0.8 } },
            { type: 'setMasterGain', payload: { gain: 0.5 } }
        );
        undoStore.set({ past: [], future: [redoNearest, redoCallback, redoStranded] });
        await flushPersistence();

        const parsed = parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY));
        expect(persistedEntryLabels(parsed.future)).toEqual(['redo-nearest']);
        expect(undoStore.value?.future).toEqual([redoNearest, redoCallback, redoStranded]);
    });
});
