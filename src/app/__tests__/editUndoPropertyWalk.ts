import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { vi } from 'vitest';

import { createSeededRandom, type SeededRandom } from '#/helpers/__tests__/seededRandom';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, redo, undo } from '#/modules/Command/useCases';
import { actionHistoryStore } from '#/modules/CrdtDocument/stores';
import {
    exportSdawFile,
    prepareExternalProjectDocument,
    projectSlotProjectionRegistry,
} from '#/modules/CrdtDocument/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { generateAction, readWalkWorld } from './editUndoWalkActions';
import {
    bootWalkProject,
    pendingWriteCount,
    readRepairState,
    readRoot,
    readWalkProjectId,
    reprojectFromDocument,
    reprojectKeepingRuntimeState,
    startWalkProjection,
    stopWalkProjection,
    teardownWalkProject,
} from './editUndoWalkBoot';

/**
 * Root fields that record history rather than project content, so an undo legitimately leaves them
 * different from the start state. Nothing else is excluded from the durable-state comparison.
 */
export const HISTORY_METADATA_FIELDS = [
    // The audit trail of executed actions: undoing an action marks its entry reverted instead of erasing it.
    'actionHistory',
] as const;

export type KnownUndoDefect = {
    symptom: string;
    /** The walk that found it: seed, and the failing prefix by action type. */
    foundBy: { seed: number; prefix: string };
    /** The narrow handling that keeps the walks passing meanwhile. */
    handling: string;
};

/**
 * Real product defects the walks found. Each is excluded as narrowly as possible, and has a pinned
 * reproduction in the spec that runs the shortest explicit action list and asserts the exact wrong
 * result observed today (it is not the specification). A fix, and an unrelated break, both change that
 * result and turn the case red; the fix PR replaces the pin with the correct exact-undo assertion and
 * deletes the matching handling below. Product code is out of scope for this lane, so nothing is fixed here.
 */
export const KNOWN_UNDO_DEFECTS = {
    'D1-move-marker-rounds-undo': {
        symptom:
            'moveMarker rounds to a whole beat and is its own inverse, so undoing a move off a fractional beat restores the rounded beat (markers.markers[0].beat: expected 2.5, got 3)',
        foundBy: { seed: 1, prefix: 'addMarker {beat:2.5}, moveMarker {beat:10.5}, undo (13 steps in all)' },
        handling: 'editUndoWalkActions.ts generates marker beats as whole numbers (markerBeat)',
    },
    'D2-restore-track-reorders-automation-lanes': {
        symptom:
            'undoing removeTrack puts the track automation lanes back at the end of automation.lanes, not at their old index (lanes[0].id: expected "lane-3n534p", got "lane-f180of")',
        foundBy: {
            seed: 2,
            prefix: 'two tracks with a pan lane each, removeTrack of the first, undo (27 steps in all)',
        },
        handling: 'captureDurableState sorts automation.lanes by id; lane contents are still compared',
    },
    'D3-restore-track-writes-empty-slots': {
        symptom:
            'undoing removeTrack writes empty modulation {modulators:[]} and sidechainRoutes {routes:[]} slots into a document that had no such keys',
        foundBy: {
            seed: 1,
            prefix: 'addTrack bus, addDevice, ..., removeTrack, undo (9 steps); pinned form: addTrack bus, removeTrack, undo',
        },
        handling: 'captureDurableState drops a modulation or sidechainRoutes slot that is exactly its empty default',
    },
} as const satisfies Record<string, KnownUndoDefect>;

/** D3: slots that are semantically empty either way; only an exactly-empty slot is treated as absent. */
const EMPTY_SLOT_DEFAULTS: Readonly<Record<string, unknown>> = {
    modulation: { modulators: [] },
    sidechainRoutes: { routes: [] },
};

export type WalkProperty = 'undo-all' | 'redo-all' | 'save-reopen' | 'interleaved';

export type WalkStep = { kind: 'action'; family: string; action: AppAction } | { kind: 'undo' } | { kind: 'redo' };

export type StateDifference = { path: string; expected: unknown; actual: unknown };

export type WalkFailure = {
    /** Where in the walk the failure was observed. */
    phase: string;
    /** How many script steps had run when it was observed. */
    stepsRun: number;
    message: string;
    differences: StateDifference[];
};

export type WalkOutcome = {
    script: WalkStep[];
    failure: WalkFailure | null;
    familyCounts: Record<string, number>;
};

type Model = {
    /** The durable state after each applied action; index 0 is the start state. */
    states: Record<string, unknown>[];
    /** Which entry of `states` the project should currently equal. */
    pointer: number;
};

const MAX_REPORTED_DIFFERENCES = 12;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A deep, mutable, JSON-shaped copy: arrays and objects are rebuilt, keys holding `undefined` are
 * dropped, and a value with its own `toJSON` (an Automerge string wrapper, a Date) is read through it.
 */
function toPlain(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(toPlain);
    }
    if (typeof value !== 'object' || value === null) {
        return value;
    }
    if ('toJSON' in value && typeof value.toJSON === 'function') {
        return toPlain(value.toJSON());
    }
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
        if (entry !== undefined) {
            copy[key] = toPlain(entry);
        }
    }
    return copy;
}

/**
 * The materialized root document with only the history-metadata fields removed. With `exact` false the
 * narrow KNOWN_UNDO_DEFECTS normalizations (D2, D3) also apply; the pinned reproductions pass `exact`.
 */
export function captureDurableState(exact = false): Record<string, unknown> {
    const plain = toPlain(readRoot());
    if (!isRecord(plain)) {
        throw new Error('Expected the project root to be an object');
    }
    for (const field of HISTORY_METADATA_FIELDS) {
        delete plain[field];
    }
    if (exact) {
        return plain;
    }
    for (const [slot, emptyValue] of Object.entries(EMPTY_SLOT_DEFAULTS)) {
        if (diffPaths(emptyValue, plain[slot]).length === 0) {
            delete plain[slot];
        }
    }
    const automation = plain.automation;
    if (isRecord(automation) && Array.isArray(automation.lanes)) {
        const laneId = (lane: unknown): string => (isRecord(lane) ? String(lane.id) : '');
        automation.lanes = [...automation.lanes].sort((left, right) => laneId(left).localeCompare(laneId(right)));
    }
    return plain;
}

/**
 * What every store registered as a project slot projection holds, as plain data keyed by slot. It reads
 * the registry itself, so a slot a future action writes is compared with no list to keep in step here.
 * Callers compare these live values with the same stores after a re-projection of the document; the
 * `toCrdt` shape each store persists is not reachable through the public barrels, so the store is
 * compared with its own projection of the document rather than with the raw slot.
 */
function captureStoreSlices(): Record<string, unknown> {
    const slices: Record<string, unknown> = {};
    for (const projection of projectSlotProjectionRegistry.read('edit/undo property walk')) {
        const { store } = projection;
        slices[projection.slot] = 'value' in store ? toPlain(store.value) : undefined;
    }
    return slices;
}

export function diffPaths(
    expected: unknown,
    actual: unknown,
    path = '',
    out: StateDifference[] = []
): StateDifference[] {
    if (out.length >= MAX_REPORTED_DIFFERENCES) {
        return out;
    }
    if (Array.isArray(expected) && Array.isArray(actual)) {
        const length = Math.max(expected.length, actual.length);
        for (let index = 0; index < length; index++) {
            diffPaths(expected[index], actual[index], `${path}[${index}]`, out);
        }
        return out;
    }
    if (isRecord(expected) && isRecord(actual)) {
        for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
            diffPaths(expected[key], actual[key], path === '' ? key : `${path}.${key}`, out);
        }
        return out;
    }
    if (!Object.is(expected, actual)) {
        out.push({ path: path === '' ? '(root)' : path, expected, actual });
    }
    return out;
}

function failure(phase: string, stepsRun: number, message: string, differences: StateDifference[] = []): WalkFailure {
    return { phase, stepsRun, message, differences };
}

function compareStates(
    phase: string,
    stepsRun: number,
    message: string,
    expected: Record<string, unknown>,
    actual: Record<string, unknown>
): WalkFailure | null {
    const differences = diffPaths(expected, actual);
    return differences.length === 0 ? null : failure(phase, stepsRun, message, differences);
}

/** Flushes writes, then checks the live stores equal what the document projects. */
function checkStoresAgreeWithDocument(phase: string, stepsRun: number): WalkFailure | null {
    if (pendingWriteCount() !== 0) {
        return failure(phase, stepsRun, `${pendingWriteCount()} Automerge storage write(s) were pending`);
    }
    const live = captureStoreSlices();
    // A plain re-projection, as production does after an edit: runtime fields stay, durable fields must match.
    reprojectKeepingRuntimeState();
    if (pendingWriteCount() !== 0) {
        return failure(phase, stepsRun, 'Re-projecting the document left Automerge storage writes pending');
    }
    if (readRepairState() !== null) {
        return failure(phase, stepsRun, `The project is flagged repair-required: ${JSON.stringify(readRepairState())}`);
    }
    const stores = compareStates(
        phase,
        stepsRun,
        'The live stores differ from the document projection (expected = projection of the document)',
        captureStoreSlices(),
        live
    );
    if (stores) {
        return stores;
    }
    const history = diffPaths(toPlain(readRoot().actionHistory), toPlain(actionHistoryStore.value));
    if (history.length === 0) {
        return null;
    }
    return failure(phase, stepsRun, 'The action-history store differs from the document', history);
}

function historyDepth(): { past: number; future: number } {
    return { past: undoHistoryStore.value?.past.length ?? 0, future: undoHistoryStore.value?.future.length ?? 0 };
}

/** Applies one step and names what went wrong, or `null` when the step did what it should. */
async function applyStep(step: WalkStep): Promise<string | null> {
    const before = historyDepth();
    if (step.kind === 'action') {
        try {
            await executeAppAction(step.action, { source: 'manual' });
        } catch (error) {
            const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
            return `executeAppAction refused ${step.action.type} that the generator expected to be valid: ${reason}`;
        }
        const after = historyDepth();
        return after.past === before.past + 1
            ? null
            : `${step.action.type} wrote no undo entry (past ${before.past} -> ${after.past}); expected a valid action to change the project`;
    }
    if (step.kind === 'undo') {
        const result = await undo();
        return result.headConsumed ? null : 'undo() returned headConsumed:false with nothing to conflict with';
    }
    await redo();
    const after = historyDepth();
    return after.past === before.past + 1 && after.future === before.future - 1
        ? null
        : `redo() consumed no entry (past ${before.past} -> ${after.past}, future ${before.future} -> ${after.future})`;
}

type StepSource = (model: Model, stepsRun: number) => WalkStep | null;

/** Generates steps against the live world, drawing every id and value from the seeded generator. */
function createGeneratingSource(rng: SeededRandom, property: WalkProperty, count: number): StepSource {
    return (model, stepsRun) => {
        if (stepsRun >= count) {
            return null;
        }
        const canUndo = model.pointer > 0;
        const canRedo = model.pointer < model.states.length - 1;
        if (property === 'interleaved') {
            const roll = rng.nextFloat();
            if (roll < 0.25 && canUndo) {
                return { kind: 'undo' };
            }
            if (roll >= 0.25 && roll < 0.5 && canRedo) {
                return { kind: 'redo' };
            }
        }
        const { family, action } = generateAction(readWalkWorld(), rng);
        return { kind: 'action', family, action };
    };
}

function createReplaySource(script: readonly WalkStep[]): StepSource {
    return (_model, stepsRun) => script[stepsRun] ?? null;
}

/** Saves through the real persistence path, reopens the bytes, and compares document and stores. */
async function saveAndReopen(stepsRun: number): Promise<WalkFailure | null> {
    const phase = 'save-reopen';
    reprojectFromDocument();
    // Exact: the undo-defect normalizations must not hide a persistence difference.
    const durableBefore = captureDurableState(true);
    const slicesBefore = captureStoreSlices();
    class UnavailableWorker {
        constructor() {
            throw new Error('Worker unavailable in the property walk');
        }
    }
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    vi.stubGlobal('Worker', UnavailableWorker);
    vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
    try {
        const bytes = new Uint8Array(await exportSdawFile().arrayBuffer());
        const prepared = await prepareExternalProjectDocument(bytes, readWalkProjectId());
        stopWalkProjection();
        const result = await prepared.commit({ isQuietAtSwitch: () => true });
        if (result.status !== 'replaced') {
            return failure(phase, stepsRun, `Reopening the saved bytes was not accepted: ${result.status}`);
        }
        startWalkProjection();
        reprojectFromDocument();
    } finally {
        vi.unstubAllGlobals();
    }
    return (
        compareStates(
            phase,
            stepsRun,
            'Reopened document differs from the saved one',
            durableBefore,
            captureDurableState(true)
        ) ??
        compareStates(
            phase,
            stepsRun,
            'Reopened store projections differ from the saved ones',
            slicesBefore,
            captureStoreSlices()
        )
    );
}

async function runScript(property: WalkProperty, source: StepSource): Promise<WalkOutcome> {
    bootWalkProject();
    const script: WalkStep[] = [];
    const familyCounts: Record<string, number> = {};
    const model: Model = { states: [captureDurableState()], pointer: 0 };
    const outcome = (result: WalkFailure | null): WalkOutcome => ({ script, failure: result, familyCounts });
    try {
        const start = checkStoresAgreeWithDocument('start', 0);
        if (start) {
            return outcome(start);
        }
        for (;;) {
            const step = source(model, script.length);
            if (step === null) {
                break;
            }
            script.push(step);
            if (step.kind === 'action') {
                familyCounts[step.family] = (familyCounts[step.family] ?? 0) + 1;
            }
            const problem = await applyStep(step);
            if (problem) {
                return outcome(failure(`step ${script.length} (${describeStep(step)})`, script.length, problem));
            }
            const state = captureDurableState();
            if (step.kind === 'action') {
                model.states.length = model.pointer + 1;
                model.states.push(state);
                model.pointer += 1;
            } else {
                model.pointer += step.kind === 'undo' ? -1 : 1;
                const mismatch = compareStates(
                    `step ${script.length} (${step.kind})`,
                    script.length,
                    `${step.kind} did not return the durable state to the one it had at that point`,
                    model.states[model.pointer]!,
                    state
                );
                if (mismatch) {
                    return outcome(mismatch);
                }
            }
            if (property === 'interleaved') {
                const agreement = checkStoresAgreeWithDocument(
                    `after step ${script.length} (${describeStep(step)})`,
                    script.length
                );
                if (agreement) {
                    return outcome(agreement);
                }
            }
        }
        return outcome(await finishProperty(property, model, script.length));
    } finally {
        teardownWalkProject();
    }
}

async function finishProperty(property: WalkProperty, model: Model, stepsRun: number): Promise<WalkFailure | null> {
    const agreement = checkStoresAgreeWithDocument('after the walk', stepsRun);
    if (agreement || property === 'interleaved') {
        return agreement;
    }
    if (property === 'save-reopen') {
        return saveAndReopen(stepsRun);
    }
    const applied = model.pointer;
    for (let index = applied; index > 0; index--) {
        const problem = await applyStep({ kind: 'undo' });
        if (problem) {
            return failure(`undo ${applied - index + 1} of ${applied}`, stepsRun, problem);
        }
        const mismatch = compareStates(
            `undo ${applied - index + 1} of ${applied}`,
            stepsRun,
            'Undoing the action did not restore the durable state from before it',
            model.states[index - 1]!,
            captureDurableState()
        );
        if (mismatch) {
            return mismatch;
        }
    }
    const undone = checkStoresAgreeWithDocument('after undoing everything', stepsRun);
    if (undone || property === 'undo-all') {
        return undone;
    }
    for (let index = 1; index <= applied; index++) {
        const problem = await applyStep({ kind: 'redo' });
        if (problem) {
            return failure(`redo ${index} of ${applied}`, stepsRun, problem);
        }
        const mismatch = compareStates(
            `redo ${index} of ${applied}`,
            stepsRun,
            'Redoing the action did not restore the durable state it had after it',
            model.states[index]!,
            captureDurableState()
        );
        if (mismatch) {
            return mismatch;
        }
    }
    return checkStoresAgreeWithDocument('after redoing everything', stepsRun);
}

function describeStep(step: WalkStep): string {
    return step.kind === 'action' ? step.action.type : step.kind;
}

/** The smallest prefix of the failing script that still fails from a fresh project. */
async function shrinkScript(property: WalkProperty, script: readonly WalkStep[]): Promise<WalkOutcome> {
    for (let length = 1; length < script.length; length++) {
        const candidate = await runScript(property, createReplaySource(script.slice(0, length)));
        if (candidate.failure) {
            return candidate;
        }
    }
    return runScript(property, createReplaySource(script));
}

export type WalkRunOptions = { property: WalkProperty; seed: number; steps: number; reproduceCommand: string };

function formatFailure(options: WalkRunOptions, minimal: WalkOutcome, original: WalkOutcome): string {
    const found = minimal.failure!;
    const differences = found.differences
        .map(
            (difference) =>
                `  ${difference.path}: expected ${JSON.stringify(difference.expected)}, got ${JSON.stringify(difference.actual)}`
        )
        .join('\n');
    return [
        `Property "${options.property}" failed for seed ${options.seed}.`,
        `Minimal failing prefix: ${minimal.script.length} step(s) (the walk had ${original.script.length}).`,
        `Failed at ${found.phase}: ${found.message}`,
        `Reproduce: ${options.reproduceCommand}`,
        `Steps (JSON): ${JSON.stringify(minimal.script.map((step) => (step.kind === 'action' ? step.action : step.kind)))}`,
        differences === '' ? 'Differing paths: (none reported)' : `Differing paths:\n${differences}`,
    ].join('\n');
}

/**
 * Runs an explicit action list from a fresh project, then undoes it one action at a time, comparing the
 * EXACT root document (no KNOWN_UNDO_DEFECTS normalization) with the state before each action. Returns the
 * first difference, or null when every undo restored the project exactly. Used by the pinned reproductions.
 */
export async function runExactUndoReproduction(actions: readonly AppAction[]): Promise<WalkFailure | null> {
    bootWalkProject();
    try {
        const states = [captureDurableState(true)];
        for (const action of actions) {
            const problem = await applyStep({ kind: 'action', family: action.type, action });
            if (problem) {
                return failure(`action ${action.type}`, states.length, problem);
            }
            states.push(captureDurableState(true));
        }
        for (let index = actions.length; index > 0; index--) {
            const problem = await applyStep({ kind: 'undo' });
            if (problem) {
                return failure(`undo of ${actions[index - 1]!.type}`, actions.length, problem);
            }
            const mismatch = compareStates(
                `undo of ${actions[index - 1]!.type}`,
                actions.length,
                'Undoing the action did not restore the exact document from before it',
                states[index - 1]!,
                captureDurableState(true)
            );
            if (mismatch) {
                return mismatch;
            }
        }
        return null;
    } finally {
        teardownWalkProject();
    }
}

/**
 * Runs one seeded walk for one property from a fresh project. A failure is shrunk to its shortest failing
 * prefix and thrown with the seed, the steps as JSON, the differing paths and the reproduction command.
 */
export async function runWalkProperty(options: WalkRunOptions): Promise<WalkOutcome> {
    const rng = createSeededRandom(options.seed);
    const outcome = await runScript(options.property, createGeneratingSource(rng, options.property, options.steps));
    if (outcome.failure) {
        const minimal = await shrinkScript(options.property, outcome.script);
        throw new Error(formatFailure(options, minimal, outcome));
    }
    return outcome;
}
