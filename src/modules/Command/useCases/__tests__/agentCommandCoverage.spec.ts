import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';

import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { getRuntimeActionTypes } from '#/modules/AiRuntime/useCases';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import { getAutomationHandlers } from '#/modules/Automation/useCases';
import { getDrumPreviewBranchHandlers } from '#/modules/CrdtDocument/useCases';
import { getChordTrackHandlers, getMidiGrooveHandlers, getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';
import { isRecord } from '#/utils/structuralEquality';

import {
    AGENT_COMMAND_LEDGER_CATEGORIES,
    assertPacketMatchesClosure,
    isInterimPacketReference,
    type AgentCommandLedgerCategory,
    type AgentCommandLedgerClosure,
    type AgentCommandLedgerEntry,
    type AgentCommandLedgerOwner,
    type AgentRuntimeActionAccountingRecord,
} from '../../models/AgentCommandLedger';
import { clearHandlerRegistry } from '../../stores/handlerRegistry';
import { executableAppActionDescriptors, isExecutableAppActionType } from '../executableAppActionRegistry';
import { getAgentCommandLedger } from '../getAgentCommandLedger';
import { getAppActionPreviewExecution } from '../getAppActionPreviewExecution';
import { getExecutableAppActionOperationVersion } from '../getExecutableAppActionOperationVersion';
import { registerProductionCommandHandlers } from '../registerProductionCommandHandlers';

type RegisteringFactory = { owner: AgentCommandLedgerOwner; factory: string };

/**
 * The owning module and the registering handler factory name, mirroring the ledger's `owner` and
 * `packet`, for every action type a production handler factory registers.
 */
function buildActionTypeOwnerMap(): Map<string, RegisteringFactory> {
    const ownerMaps: readonly [AgentCommandLedgerOwner, string, Record<string, unknown>][] = [
        ['Arrangement', 'getArrangementHandlers', getArrangementHandlers()],
        ['AudioRendering', 'getAudioRenderingHandlers', getAudioRenderingHandlers()],
        ['Automation', 'getAutomationHandlers', getAutomationHandlers()],
        [
            'CrdtDocument',
            'getDrumPreviewBranchHandlers',
            getDrumPreviewBranchHandlers({ canMutateBranchMetadata: () => true }),
        ],
        ['MIDI', 'getMidiNoteTransformHandlers', getMidiNoteTransformHandlers()],
        ['MIDI', 'getChordTrackHandlers', getChordTrackHandlers()],
        ['MIDI', 'getMidiGrooveHandlers', getMidiGrooveHandlers()],
        ['Project', 'getProjectHandlers', getProjectHandlers()],
        ['Transport', 'getTransportHandlers', getTransportHandlers()],
        ['Yeast', 'getYeastHandlers', getYeastHandlers()],
    ];
    const actionTypeToOwner = new Map<string, RegisteringFactory>();
    for (const [owner, factory, handlerMap] of ownerMaps) {
        for (const actionType of Object.keys(handlerMap)) {
            actionTypeToOwner.set(actionType, { owner, factory });
        }
    }
    return actionTypeToOwner;
}

/**
 * Every runtime action type is covered exactly once, by an executable descriptor or by one
 * accounting record, and no record names a type the runtime vocabulary no longer holds. Nothing
 * outside agent scope may be an undoable project edit: an edit the user can undo is one an agent
 * could be asked to make, so it is interim work, never out of scope. Throws an error naming every
 * type that breaks a rule.
 */
function assertRuntimeActionCensus(
    runtimeActionTypes: readonly string[],
    registeredActionTypes: readonly string[],
    records: readonly AgentRuntimeActionAccountingRecord[],
    undoableHandlerTypes: ReadonlySet<string>
): void {
    const runtime = new Set(runtimeActionTypes);
    const registered = new Set(registeredActionTypes);
    const recordedTypes = records.flatMap((record) => record.actionTypes);
    const recorded = new Set(recordedTypes);
    const unaccounted = runtimeActionTypes.filter((type) => !registered.has(type) && !recorded.has(type));
    const distinctRecorded = recordedTypes.filter((type, index) => recordedTypes.indexOf(type) === index);
    const registeredAndRecorded = distinctRecorded.filter((type) => registered.has(type));
    const recordedTwice = distinctRecorded.filter(
        (type) => recordedTypes.indexOf(type) !== recordedTypes.lastIndexOf(type)
    );
    const stale = distinctRecorded.filter((type) => !runtime.has(type));
    const outsideScopeTypes = records
        .filter((record) => record.kind === 'outside-agent-scope')
        .flatMap((record) => record.actionTypes);
    const undoableOutsideScope = outsideScopeTypes.filter((type) => undoableHandlerTypes.has(type));
    const problems = [
        ...undoableOutsideScope.map((type) => `${type}: outside agent scope but its handler is undoable`),
        ...unaccounted.map((type) => `${type}: no executable descriptor and no accounting record`),
        ...registeredAndRecorded.map((type) => `${type}: registered and also recorded`),
        ...recordedTwice.map((type) => `${type}: recorded more than once`),
        ...stale.map((type) => `${type}: recorded but not a runtime action type`),
    ];
    if (problems.length > 0) {
        throw new Error(`Runtime action census failed:\n${problems.join('\n')}`);
    }
}

function getRegisteredActionTypes(): string[] {
    return executableAppActionDescriptors.map((descriptor) => descriptor.actionType);
}

/** Every action type a production handler registers undoable, read from the real handler maps. */
function getUndoableHandlerTypes(): ReadonlySet<string> {
    const handlerMaps: readonly Record<string, unknown>[] = getProductionCommandHandlerMaps({
        canMutateBranchMetadata: () => true,
    });
    return new Set(
        handlerMaps.flatMap((handlerMap) =>
            Object.entries(handlerMap)
                .filter(([, handler]) => isRecord(handler) && handler.undoable === true)
                .map(([actionType]) => actionType)
        )
    );
}

function getLiveAccounting(): readonly AgentRuntimeActionAccountingRecord[] {
    const records = getAgentCommandLedger().runtimeActionAccounting;
    if (records === undefined) {
        throw new Error('The live ledger must publish its runtime action accounting');
    }
    return records;
}

describe('runtime action census', () => {
    it('covers every live runtime action type exactly once by a descriptor or an accounting record', () => {
        expect(() =>
            assertRuntimeActionCensus(
                getRuntimeActionTypes(),
                getRegisteredActionTypes(),
                getLiveAccounting(),
                getUndoableHandlerTypes()
            )
        ).not.toThrow();
    });

    it('fails, naming the type, when a record puts a type whose handler is undoable outside agent scope', () => {
        const undoableOutsideScope: AgentRuntimeActionAccountingRecord = {
            kind: 'outside-agent-scope',
            category: 'view',
            reason: 'undoable fixture',
            actionTypes: ['hideTrack'],
        };
        expect(() =>
            assertRuntimeActionCensus(['hideTrack'], [], [undoableOutsideScope], new Set(['hideTrack']))
        ).toThrowError(/hideTrack: outside agent scope but its handler is undoable/);
        expect(() => assertRuntimeActionCensus(['hideTrack'], [], [undoableOutsideScope], new Set())).not.toThrow();
    });

    it('keeps mixer snapshot actions out of AI runtime and executable discovery', () => {
        for (const actionType of ['editMixerSnapshot', 'applyMixerSnapshot']) {
            expect(getRuntimeActionTypes()).not.toContain(actionType);
            expect(getRegisteredActionTypes()).not.toContain(actionType);
        }
        expect(getRuntimeActionTypes()).toContain('setTrackGain');
        expect(getRegisteredActionTypes()).toContain('setTrackGain');
    });

    it('reads every undoable handler type from the production handler maps', () => {
        const undoable = getUndoableHandlerTypes();
        expect(undoable.has('addTrack')).toBe(true);
        expect(undoable.has('selectTrack')).toBe(false);
    });

    it('fails, naming the type, when a runtime action type has neither a descriptor nor a record', () => {
        expect(() =>
            assertRuntimeActionCensus(
                [...getRuntimeActionTypes(), 'fabricatedRuntimeAction'],
                getRegisteredActionTypes(),
                getLiveAccounting(),
                getUndoableHandlerTypes()
            )
        ).toThrowError(/fabricatedRuntimeAction: no executable descriptor and no accounting record/);
    });

    it('fails, naming the type, when a record names a type the runtime vocabulary does not hold', () => {
        const staleRecord: AgentRuntimeActionAccountingRecord = {
            kind: 'outside-agent-scope',
            category: 'view',
            reason: 'stale fixture',
            actionTypes: ['retiredRuntimeAction'],
        };
        expect(() =>
            assertRuntimeActionCensus(
                getRuntimeActionTypes(),
                getRegisteredActionTypes(),
                [...getLiveAccounting(), staleRecord],
                getUndoableHandlerTypes()
            )
        ).toThrowError(/retiredRuntimeAction: recorded but not a runtime action type/);
    });

    it('fails, naming the type, when a registered command is also recorded or a type is recorded twice', () => {
        const doubleRecord: AgentRuntimeActionAccountingRecord = {
            kind: 'outside-agent-scope',
            category: 'view',
            reason: 'double fixture',
            actionTypes: ['addTrack', 'selectTrack'],
        };
        const run = () =>
            assertRuntimeActionCensus(
                getRuntimeActionTypes(),
                getRegisteredActionTypes(),
                [...getLiveAccounting(), doubleRecord],
                getUndoableHandlerTypes()
            );
        expect(run).toThrowError(/addTrack: registered and also recorded/);
        expect(run).toThrowError(/selectTrack: recorded more than once/);
    });

    it('gives every record a reason and cites, for each interim edit, the packet it waits on', () => {
        const packetByActionType: Record<string, string> = {};
        for (const record of getLiveAccounting()) {
            expect(record.reason.length).toBeGreaterThan(0);
            expect(record.actionTypes.length).toBeGreaterThan(0);
            if (record.kind === 'interim-unsupported') {
                for (const actionType of record.actionTypes) {
                    packetByActionType[actionType] = record.packet;
                }
            }
        }

        expect(packetByActionType).toEqual({
            clearChordTrack: '#8043',
            createPatternInstance: '#8043',
            deleteTime: '#8054',
            detachPatternInstance: '#8043',
            duplicateTimeRange: '#8054',
            humanizeNotes: '#7980',
            insertTime: '#8054',
            reverseClip: '#8043',
            scaleVelocities: '#7980',
            setCountInBars: '#7980',
            setPreRollBars: '#7980',
            toggleChordTrack: '#8043',
            toggleCountIn: '#7980',
            togglePreRoll: '#7980',
            unfreezeTrack: '#8043',
        });
    });

    it('holds exactly the edits that wait on value and time-phrase grounding as interim', () => {
        const interim = getLiveAccounting()
            .filter((record) => record.kind === 'interim-unsupported')
            .flatMap((record) => record.actionTypes);

        expect([...interim].sort()).toEqual([
            'clearChordTrack',
            'createPatternInstance',
            'deleteTime',
            'detachPatternInstance',
            'duplicateTimeRange',
            'humanizeNotes',
            'insertTime',
            'reverseClip',
            'scaleVelocities',
            'setCountInBars',
            'setPreRollBars',
            'toggleChordTrack',
            'toggleCountIn',
            'togglePreRoll',
            'unfreezeTrack',
        ]);
    });
});

describe('agent command ledger coverage', () => {
    beforeEach(() => {
        clearHandlerRegistry();
        registerProductionCommandHandlers([
            getArrangementHandlers(),
            getAudioRenderingHandlers(),
            getAutomationHandlers(),
            getDrumPreviewBranchHandlers({ canMutateBranchMetadata: () => true }),
            getMidiNoteTransformHandlers(),
            getChordTrackHandlers(),
            getMidiGrooveHandlers(),
            getProjectHandlers(),
            getTransportHandlers(),
            getYeastHandlers(),
        ]);
    });

    afterEach(() => {
        clearHandlerRegistry();
    });

    it('publishes schema version 1', () => {
        expect(getAgentCommandLedger().schemaVersion).toBe(1);
    });

    it('holds exactly one ledger entry per registered executable command, without duplicates', () => {
        const ledgerOperationIds = getAgentCommandLedger()
            .entries.map((entry) => entry.operationId)
            .sort();
        const registeredActionTypes = executableAppActionDescriptors.map((descriptor) => descriptor.actionType).sort();

        expect(ledgerOperationIds).toEqual(registeredActionTypes);
        expect(new Set(ledgerOperationIds).size).toBe(ledgerOperationIds.length);
    });

    it('carries the descriptor operation version for every entry', () => {
        for (const entry of getAgentCommandLedger().entries) {
            expect(isExecutableAppActionType(entry.operationId)).toBe(true);
            if (!isExecutableAppActionType(entry.operationId)) {
                continue;
            }
            expect(entry.descriptorVersion).toBe(getExecutableAppActionOperationVersion(entry.operationId));
        }
    });

    it('names the actual registering handler module as owner for every entry', () => {
        const actionTypeToOwner = buildActionTypeOwnerMap();

        for (const entry of getAgentCommandLedger().entries) {
            expect(entry.owner).toBe(actionTypeToOwner.get(entry.operationId)?.owner);
        }
    });

    it('names the registering handler factory as packet for every supported entry', () => {
        const actionTypeToOwner = buildActionTypeOwnerMap();

        for (const entry of getAgentCommandLedger().entries) {
            if (entry.closure !== 'supported') {
                continue;
            }
            expect(entry.packet).toBe(actionTypeToOwner.get(entry.operationId)?.factory);
        }
    });

    it('has every live entry supported, each packet naming its registering factory', () => {
        expectTypeOf<AgentCommandLedgerClosure>().toEqualTypeOf<'supported' | 'interim-unsupported'>();
        const actionTypeToOwner = buildActionTypeOwnerMap();

        for (const entry of getAgentCommandLedger().entries) {
            expect(entry.closure).toBe('supported');
            expect(entry.packet).toBe(actionTypeToOwner.get(entry.operationId)?.factory);
        }
    });

    it('classifies packet format through isInterimPacketReference, matching each closure', () => {
        const supportedEntry: AgentCommandLedgerEntry = {
            operationId: 'addTrack',
            category: 'track',
            owner: 'Arrangement',
            descriptorVersion: 1,
            packet: 'getArrangementHandlers',
            closure: 'supported',
        };
        const interimEntry: AgentCommandLedgerEntry = {
            ...supportedEntry,
            packet: '#2372',
            closure: 'interim-unsupported',
        };

        expect(isInterimPacketReference(supportedEntry.packet)).toBe(false);
        expect(isInterimPacketReference(interimEntry.packet)).toBe(true);
    });

    it('classifies packet reference syntax on boundary inputs', () => {
        expect(isInterimPacketReference('#')).toBe(false);
        expect(isInterimPacketReference('#2372x')).toBe(false);
        expect(isInterimPacketReference('2372')).toBe(false);
        expect(isInterimPacketReference('#2372')).toBe(true);
    });

    it('rejects a supported entry whose packet is a tracker reference, naming the operationId', () => {
        const mismatchedEntry: AgentCommandLedgerEntry = {
            operationId: 'addTrack',
            category: 'track',
            owner: 'Arrangement',
            descriptorVersion: 1,
            packet: '#2372',
            closure: 'supported',
        };

        expect(() => assertPacketMatchesClosure(mismatchedEntry)).toThrowError(/addTrack/);
    });

    it('rejects an interim-unsupported entry whose packet names a handler factory, naming the operationId', () => {
        const mismatchedEntry: AgentCommandLedgerEntry = {
            operationId: 'addTrack',
            category: 'track',
            owner: 'Arrangement',
            descriptorVersion: 1,
            packet: 'getArrangementHandlers',
            closure: 'interim-unsupported',
        };

        expect(() => assertPacketMatchesClosure(mismatchedEntry)).toThrowError(/addTrack/);
    });

    it('reads a literal operationId-to-category mapping for every populated category', () => {
        const entriesByOperationId = new Map(
            getAgentCommandLedger().entries.map((entry) => [entry.operationId, entry.category])
        );
        const expectedCategoryByOperationId: Record<string, AgentCommandLedgerCategory> = {
            addMarker: 'project-timeline',
            addTrack: 'track',
            addClip: 'clip',
            transposeNotes: 'midi',
            setClipFade: 'audio-editing',
            quantizeTransients: 'audio-editing',
            stripSilence: 'audio-editing',
            extractGroove: 'midi',
            applyGroove: 'midi',
            addDevice: 'device',
            setDeviceParameter: 'parameter',
            addAdjustmentRegion: 'automation',
            createBus: 'routing',
            importStemSet: 'asset',
            renderProjectSections: 'render-freeze-export',
            createDrumPreviewBranches: 'branch',
        };

        for (const [operationId, expectedCategory] of Object.entries(expectedCategoryByOperationId)) {
            expect(entriesByOperationId.get(operationId)).toBe(expectedCategory);
        }
    });

    it('carries previewExecution equal to getAppActionPreviewExecution for every entry, and the field discriminates', () => {
        const entries = getAgentCommandLedger().entries;
        for (const entry of entries) {
            expect(isExecutableAppActionType(entry.operationId)).toBe(true);
            if (!isExecutableAppActionType(entry.operationId)) {
                continue;
            }
            expect(entry.previewExecution).toBe(getAppActionPreviewExecution(entry.operationId));
        }
        expect(entries.some((entry) => entry.previewExecution === 'isolated-project')).toBe(true);
        expect(entries.some((entry) => entry.previewExecution !== 'isolated-project')).toBe(true);
    });

    it('covers every category exactly once, either by a ledger entry or by an uncovered-category record', () => {
        const dto = getAgentCommandLedger();
        const categoriesWithEntries = new Set(dto.entries.map((entry) => entry.category));
        const uncoveredCategories = new Set(dto.uncoveredCategories.map((record) => record.category));

        for (const category of AGENT_COMMAND_LEDGER_CATEGORIES) {
            expect(categoriesWithEntries.has(category)).not.toBe(uncoveredCategories.has(category));
        }
        for (const record of dto.uncoveredCategories) {
            expect(record.packet).toMatch(/^#\d+$/);
        }
    });

    it('marks minimumWriteSet true exactly for visible bounded-reversible descriptors', () => {
        const dto = getAgentCommandLedger();

        for (const descriptor of executableAppActionDescriptors) {
            const discoverability =
                'discoverability' in descriptor ? (descriptor.discoverability ?? 'visible') : 'visible';
            const expectedMinimumWriteSet = descriptor.risk === 'bounded-reversible' && discoverability === 'visible';
            const entry = dto.entries.find((candidate) => candidate.operationId === descriptor.actionType);

            expect(entry?.minimumWriteSet).toBe(expectedMinimumWriteSet);
        }
    });

    it('draws every entry category from the published category union', () => {
        expectTypeOf<
            ReturnType<typeof getAgentCommandLedger>['entries'][number]['category']
        >().toEqualTypeOf<AgentCommandLedgerCategory>();

        for (const entry of getAgentCommandLedger().entries) {
            expect((AGENT_COMMAND_LEDGER_CATEGORIES as readonly string[]).includes(entry.category)).toBe(true);
        }
    });
});
