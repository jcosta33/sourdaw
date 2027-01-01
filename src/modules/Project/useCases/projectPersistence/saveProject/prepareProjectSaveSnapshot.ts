import {
    captureAutomergeStoragePreparationScope,
    captureAutomergeStorageTransactionScope,
} from '#/infra/store/storage/createAutomergeStorage';
import { markerStore, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
import {
    captureProjectRevision,
    DOC_PREFIX_ROOT,
    getCrdtDoc,
    settlePendingProjectWritesAndCaptureRevision,
    subscribeToCrdtChanges,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { tempoMapStore, timeSignatureMapStore } from '#/modules/Transport/stores';
import { type HandlerCommitValidation, type HandlerExecutionResult } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import {
    arrangementStore,
    defaultArrangementStoreState,
    prepareArrangementStoreState,
} from '../../../stores/arrangementStore';
import { projectStore, type ProjectStoreState } from '../../../stores/projectStore';
import { takeSnapshot } from '../../arrangement/takeSnapshot';

import { authorizedPreparations, type SavePreparationIntent } from './savePreparationAuthority';

/** A retry is safe only when the caller still owns the same active project. */
class ProjectSavePreparationStaleError extends Error {
    constructor() {
        super('Project Save inputs changed during preparation');
        this.name = 'ProjectSavePreparationStaleError';
    }
}

function snapshotStores() {
    return [trackStore, automationStore, midiStore, tempoMapStore, timeSignatureMapStore, markerStore, takeLaneStore];
}

function snapshotSources(): readonly unknown[] {
    return snapshotStores().map((store) => store.value);
}

/**
 * A running freeze reports progress by rewriting `freezeState.renderProgress` in the live track
 * store while its action transaction is still open. Those ticks are progress, not project content:
 * the committed revision does not move, and a Save whose preparation was captured between two of
 * them still describes the project it means to persist. Strip only that field for the currency
 * check; the freeze status, every other track field and every other store still stale the Save.
 */
function withoutFreezeRenderProgress(value: unknown): unknown {
    if (!isRecord(value) || !Array.isArray(value.tracks)) {
        return value;
    }
    const tracks: readonly unknown[] = value.tracks;
    const stripped = tracks.map((track) => {
        if (!isRecord(track) || !isRecord(track.freezeState) || !('renderProgress' in track.freezeState)) {
            return track;
        }
        const { renderProgress: _renderProgress, ...freezeState } = track.freezeState;
        return { ...track, freezeState };
    });
    return stripped.some((track, index) => track !== tracks[index]) ? { ...value, tracks: stripped } : value;
}

function snapshotSourceMatches(value: unknown, expected: unknown, index: number): boolean {
    if (value === expected) {
        return true;
    }
    // Only the live track store carries the running freeze's progress ticks.
    return index === 0 && valuesEqual(withoutFreezeRenderProgress(value), withoutFreezeRenderProgress(expected));
}

function canonicalValue(value: unknown): unknown {
    const json: unknown = JSON.stringify(value);
    if (typeof json !== 'string') {
        throw new TypeError('Project Save preparation requires serializable state');
    }
    const canonical: unknown = JSON.parse(json);
    return canonical;
}

function captureSaveInputs(readCurrentProject: () => ProjectStoreState) {
    const revision = settlePendingProjectWritesAndCaptureRevision();
    const project = readCurrentProject();
    const root = getCrdtDoc(DOC_PREFIX_ROOT);
    const rootMeta = root?.projectMeta;
    if (
        !root ||
        !isRecord(rootMeta) ||
        rootMeta.projectId !== project.projectId ||
        rootMeta.createdAt !== project.createdAt
    ) {
        throw new Error('Project Save preparation requires matching native metadata');
    }

    const arrangements = arrangementStore.value;
    const active = arrangements?.arrangements.find((row) => row.id === arrangements.activeArrangementId);
    if (!arrangements || !active) {
        throw new Error('Project Save preparation requires an active arrangement');
    }

    const initializeLegacyArrangement = root.arrangements === undefined;
    let nextArrangements = defaultArrangementStoreState;
    if (!initializeLegacyArrangement) {
        nextArrangements = {
            ...arrangements,
            arrangements: arrangements.arrangements.map((row) =>
                row === active ? takeSnapshot(row.id, row.name) : row
            ),
        };
    }
    const sources = snapshotSources();
    const updatedAt = Date.now();
    return {
        revision,
        project,
        arrangements,
        sources,
        nextProject: { ...project, updatedAt, dirty: true },
        initializeLegacyArrangement,
        nextArrangements,
        expectedArrangements: canonicalValue(nextArrangements),
        expectedMetadata: { ...rootMeta, updatedAt },
    };
}

function createSaveCommitValidation(
    assertCurrent: () => void,
    markStale: () => void,
    inputs: ReturnType<typeof captureSaveInputs>
): HandlerCommitValidation {
    function validateCurrent(): string | null {
        try {
            assertCurrent();
            return null;
        } catch (error) {
            if (error instanceof ProjectSavePreparationStaleError) {
                markStale();
                return error.message;
            }
            throw error;
        }
    }

    return {
        beforeCommit: validateCurrent,
        documentId: DOC_PREFIX_ROOT,
        validateDocument: (document) => {
            const stale = validateCurrent();
            if (stale) {
                return stale;
            }
            if (
                valuesEqual(document.arrangements, inputs.expectedArrangements) &&
                valuesEqual(document.projectMeta, inputs.expectedMetadata)
            ) {
                return null;
            }
            return 'Prepared Save arrangement or project metadata changed before publication';
        },
        release: () => undefined,
    };
}

type ArrangementPlan = NonNullable<ReturnType<typeof prepareArrangementStoreState>>;

function planArrangement(
    scope: Parameters<typeof prepareArrangementStoreState>[0],
    inputs: ReturnType<typeof captureSaveInputs>
): ArrangementPlan | undefined {
    if (inputs.initializeLegacyArrangement || valuesEqual(inputs.arrangements, inputs.expectedArrangements)) {
        return undefined;
    }
    const plan = prepareArrangementStoreState(scope, inputs.nextArrangements);
    if (!plan) {
        throw new Error('Bounded native Save preparation is unavailable');
    }
    return plan;
}

/**
 * Abort the returned signal once a change has made this Save's inputs stale. A Worker round trip over a
 * dense project takes seconds, and the Save only discovers a concurrent edit when it returns, so the retry
 * would otherwise start that much later (#7500).
 *
 * CRDT change notifications fire in the turn a commit publishes, so they cover every CRDT-backed input,
 * including stores this module does not know about, such as Detect's warp states. The project store also
 * holds keys that are not CRDT-backed (dirty, loading, identity), so it is watched directly. Changes to the
 * load-failure and repair-state stores are left to the check after the request; they end the Save without
 * a retry anyway. A notification does not mean an edit, so each is judged by the Save's own currency check.
 */
function abortWhenSaveInputsGoStale(
    signal: AbortSignal,
    assertPreparationCurrent: () => void
): { signal: AbortSignal; stop: () => void } {
    const controller = new AbortController();
    function abortIfStale(): void {
        if (controller.signal.aborted) {
            return;
        }
        try {
            assertPreparationCurrent();
        } catch {
            controller.abort(new ProjectSavePreparationStaleError());
        }
    }
    const unsubscribers = [subscribeToCrdtChanges(abortIfStale), projectStore.subscribe(abortIfStale)];
    return {
        signal: AbortSignal.any([signal, controller.signal]),
        stop: () => {
            for (const unsubscribe of unsubscribers) {
                unsubscribe();
            }
        },
    };
}

async function materializeArrangement(
    plan: ArrangementPlan,
    signal: AbortSignal,
    assertPreparationCurrent: () => void
): Promise<void> {
    plan.clone();
    const request = plan.requestMaterialization;
    if (request) {
        const watched = abortWhenSaveInputsGoStale(signal, assertPreparationCurrent);
        try {
            await request(watched.signal);
        } catch (error) {
            // Reclassify a superseded plan even when Worker admission refuses it first.
            assertPreparationCurrent();
            throw error;
        } finally {
            watched.stop();
        }
    }
    // Roots with explicit native authors intentionally materialize locally to preserve authorship.
    assertPreparationCurrent();
    plan.materialize();
}

/** Stage only the exact request minted by the owning Save. Replay and reconstructed arguments have no authority. */
export async function prepareProjectSaveSnapshot(
    intent: SavePreparationIntent,
    signal: AbortSignal | undefined
): Promise<HandlerExecutionResult> {
    const request = authorizedPreparations.get(intent);
    authorizedPreparations.delete(intent);
    if (!request || !signal) {
        throw new Error('Project Save preparation requires its owning request');
    }
    const preparationScope = captureAutomergeStoragePreparationScope();
    const scope = captureAutomergeStorageTransactionScope();
    if (!preparationScope) {
        throw new Error('Project Save preparation requires an open action transaction');
    }

    const readCurrentProject = request.readProject;
    const inputs = captureSaveInputs(readCurrentProject);
    let expectedProject = inputs.project;
    let expectedArrangements = inputs.arrangements;

    function assertCurrent(): void {
        if (
            readCurrentProject() !== expectedProject ||
            arrangementStore.value !== expectedArrangements ||
            captureProjectRevision() !== inputs.revision ||
            snapshotSources().some((value, index) => !snapshotSourceMatches(value, inputs.sources[index], index))
        ) {
            throw new ProjectSavePreparationStaleError();
        }
    }

    const plan = planArrangement(preparationScope, inputs);
    try {
        if (plan) {
            await materializeArrangement(plan, signal, assertCurrent);
        }
        scope(() => {
            assertCurrent();
            projectStore.set(inputs.nextProject);
            const stagedProject = projectStore.value;
            if (!stagedProject || !valuesEqual(stagedProject, inputs.nextProject)) {
                throw new ProjectSavePreparationStaleError();
            }
            expectedProject = stagedProject;
            if (inputs.initializeLegacyArrangement) {
                // The bounded Worker owns the array. Begin with the small legacy default and let
                // the next Save action prepare the live rows without creating the sibling pointer.
                arrangementStore.set(inputs.nextArrangements);
            } else if (plan && !plan.stage()) {
                throw new ProjectSavePreparationStaleError();
            }
            const stagedArrangements = arrangementStore.value;
            if (!stagedArrangements || !valuesEqual(stagedArrangements, inputs.expectedArrangements)) {
                throw new ProjectSavePreparationStaleError();
            }
            expectedArrangements = stagedArrangements;
            assertCurrent();
        });
        request.initializedLegacyArrangement = inputs.initializeLegacyArrangement;
        return {
            status: 'written',
            commitValidation: createSaveCommitValidation(
                assertCurrent,
                () => {
                    request.stale = true;
                },
                inputs
            ),
        };
    } catch (error) {
        if (error instanceof ProjectSavePreparationStaleError) {
            request.stale = true;
            return { status: 'no-write' };
        }
        throw error;
    } finally {
        plan?.discard();
    }
}
