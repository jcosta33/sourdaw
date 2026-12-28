import {
    type ChangeFn,
    type Doc,
    type Heads,
    change,
    clone,
    free,
    getActorId,
    getAuthor,
    getBackend,
    getHeads,
    save,
} from '@automerge/automerge';

import { type CanonicalStorageSlotMutation } from '#/infra/store/storage/applyCanonicalStorageSlotMutation';
import {
    type AutomergeStoragePreparationOptions,
    captureAutomergeStorageMutationAuthority,
} from '#/infra/store/storage/createAutomergeStorage';

import { type DocId } from '../../models/CrdtDocumentTypes';
import {
    type ProspectiveMutationWorkerRequest,
    type ProspectiveMutationWorkerResult,
} from '../../models/ProspectiveMutationWorkerProtocol';
import { isAbsentNativeAuthor } from '../../transformers/nativeChangeMetadata';
import { admitBoundedNativeSequence } from '../admitBoundedNativeSequence';
import { adoptProspectiveMutationChanges } from '../adoptProspectiveMutationChanges';
import { assertCompleteCanonicalChange } from '../assertCompleteCanonicalChange';
import { requestProspectiveMutation } from '../prospectiveMutationWorkerClient';

import { type PublishMutationInput } from './repositoryState';
import {
    type CloneProspectiveMutationInput,
    type PreparedProspectiveMutation,
    type ProspectiveAuthority,
    type ProspectiveValidation,
} from './types';

type MaterializationRequest = (signal: AbortSignal) => Promise<void>;

export type ProspectiveCloneDependencies = {
    readonly captureBeforeMutation: (id: DocId, snapshotTransaction?: object) => void;
    readonly publishMutation: <TOutput>(input: PublishMutationInput<TOutput>) => void;
    readonly preparedCandidates: WeakSet<object>;
};

export type ProspectiveCloneSetup<TDoc> = {
    readonly input: CloneProspectiveMutationInput<TDoc>;
    readonly doc: Doc<TDoc>;
    readonly authority: ProspectiveAuthority;
    readonly dependencies: ProspectiveCloneDependencies;
};

export type ProspectiveCloneHandle<TDoc> = {
    requestMaterialization: MaterializationRequest | undefined;
    isCurrent(): boolean;
    discard(): void;
    materialize(): PreparedProspectiveMutation<TDoc>;
};

type PublishPreparedInput<TDoc> = {
    readonly id: DocId;
    readonly message: string | undefined;
    readonly snapshotTransaction: object | undefined;
    readonly localSlots: readonly string[] | undefined;
    readonly validation: ProspectiveValidation<TDoc>;
    readonly preparedCandidateChangeFn: ChangeFn<TDoc> | undefined;
};

type PreparedCandidateControl<TDoc> = {
    updated: Doc<TDoc>;
    consumed: boolean;
    published: boolean;
    released: boolean;
};

function releaseUnpublished<TDoc>(control: PreparedCandidateControl<TDoc>): void {
    if (control.published || control.released) {
        return;
    }
    control.released = true;
    free(control.updated);
}

function applyChangeMessage<TDoc>(doc: Doc<TDoc>, changeFn: ChangeFn<TDoc>, message: string | undefined): Doc<TDoc> {
    if (message) {
        return change(doc, { message }, changeFn);
    }
    return change(doc, changeFn);
}

function resolveNativeAuthor<TDoc>(
    doc: Doc<TDoc>,
    canonicalMutation: CanonicalStorageSlotMutation | undefined
): ReturnType<typeof getAuthor> | undefined {
    if (!canonicalMutation) {
        return undefined;
    }
    return getAuthor(doc);
}

class ProspectiveClone<TDoc> {
    private candidate: Doc<TDoc> | undefined;
    private admittedSequence: Doc<TDoc> | undefined = undefined;
    private cloneConsumed = false;
    private workerRequested = false;
    private workerResult: ProspectiveMutationWorkerResult | undefined = undefined;
    private removeMaterializationAbortListener: (() => void) | undefined = undefined;
    private readonly controller: AbortController;
    private readonly boundedPreparation: AutomergeStoragePreparationOptions | undefined;
    private readonly assertSequenceAuthority: () => void;
    private readonly actor: string;
    private readonly previousHeads: Heads;
    readonly requestMaterialization: MaterializationRequest | undefined = undefined;

    constructor(private readonly setup: ProspectiveCloneSetup<TDoc>) {
        const { input, doc, authority } = setup;

        this.actor = getActorId(doc);
        this.previousHeads = getHeads(doc);
        this.candidate = clone(doc, { actor: this.actor });
        authority.assertCurrent();

        this.controller = new AbortController();
        this.assertSequenceAuthority = captureAutomergeStorageMutationAuthority(() => {
            if (this.cloneConsumed) {
                throw new Error('Prospective clone has already settled');
            }
            authority.assertCurrent();
        });

        const nativeAuthor = resolveNativeAuthor(doc, input.canonicalMutation);
        const hasAbsentAuthor = isAbsentNativeAuthor(nativeAuthor);
        if (hasAbsentAuthor) {
            this.boundedPreparation = input.preparationOptions;
        } else {
            this.boundedPreparation = undefined;
        }

        if (input.canonicalMutation && hasAbsentAuthor) {
            const mutation = input.canonicalMutation;
            this.requestMaterialization = (signal: AbortSignal): Promise<void> =>
                this.requestMaterializationSequence(signal, mutation);
        }
    }

    private releaseClone(): void {
        this.removeMaterializationAbortListener?.();
        this.removeMaterializationAbortListener = undefined;
        if (this.candidate) {
            free(this.candidate);
            this.candidate = undefined;
        }
        if (this.admittedSequence) {
            free(this.admittedSequence);
            this.admittedSequence = undefined;
        }
    }

    private encodeSeed(candidate: Doc<TDoc>): Uint8Array<ArrayBuffer> {
        const encodingClone = clone(candidate, { actor: this.actor });
        try {
            if (this.boundedPreparation) {
                return Uint8Array.from(getBackend(encodingClone).saveNoCompress());
            }
            return Uint8Array.from(save(encodingClone));
        } finally {
            free(encodingClone);
        }
    }

    private createRequest(
        seed: Uint8Array<ArrayBuffer>,
        mutation: CanonicalStorageSlotMutation
    ): ProspectiveMutationWorkerRequest {
        return {
            seed,
            heads: this.previousHeads,
            actor: this.actor,
            message: this.setup.input.message,
            mutation,
        };
    }

    private admitSequenceResponse(
        response: Promise<ProspectiveMutationWorkerResult>,
        materializationSignal: AbortSignal,
        mutation: CanonicalStorageSlotMutation,
        ownedPath: AutomergeStoragePreparationOptions['ownedPath']
    ): Promise<void> {
        let captured = this.candidate;
        this.candidate = undefined;
        return response
            .then(async (result) => {
                if (!captured || this.cloneConsumed) {
                    throw new Error('Prospective clone has already settled');
                }
                const owned = captured;
                captured = undefined;
                const admitted = await admitBoundedNativeSequence({
                    candidate: owned,
                    source: this.setup.doc,
                    result,
                    previousHeads: this.previousHeads,
                    actor: this.actor,
                    message: this.setup.input.message,
                    key: mutation.key,
                    ownedPath,
                    signal: materializationSignal,
                    assertCurrent: this.assertSequenceAuthority,
                });
                try {
                    materializationSignal.throwIfAborted();
                    this.assertSequenceAuthority();
                    this.admittedSequence = admitted;
                } catch (error) {
                    free(admitted);
                    throw error;
                }
                return undefined;
            })
            .catch((error: unknown) => {
                if (captured) {
                    free(captured);
                    captured = undefined;
                }
                this.releaseClone();
                throw error;
            });
    }

    private adoptWorkerResult(result: ProspectiveMutationWorkerResult): void {
        if (this.cloneConsumed) {
            return;
        }
        const started = performance.now();
        try {
            if (result.changes.length > 1) {
                throw new Error('Prospective mutation Worker changed native authorship');
            }
            for (const bytes of result.changes) {
                assertCompleteCanonicalChange(bytes);
            }
            this.workerResult = result;
        } finally {
            performance.measure('automerge-prospective-response-task', {
                start: started,
                end: performance.now(),
            });
            performance.clearMeasures('automerge-prospective-response-task');
        }
    }

    private requestMaterializationSequence(signal: AbortSignal, mutation: CanonicalStorageSlotMutation): Promise<void> {
        const candidate = this.candidate;
        if (this.cloneConsumed || this.workerRequested || !candidate) {
            throw new Error('Prospective clone has already settled');
        }
        this.setup.authority.assertCurrent();
        this.workerRequested = true;
        try {
            const materializationSignal = AbortSignal.any([signal, this.controller.signal]);
            const abort = (): void => {
                this.cloneConsumed = true;
                this.workerResult = undefined;
                this.releaseClone();
            };
            materializationSignal.addEventListener('abort', abort, { once: true });
            this.removeMaterializationAbortListener = () => materializationSignal.removeEventListener('abort', abort);
            // Encoding must not consume the retained adoption clone's persistence cursor.
            const seed = this.encodeSeed(candidate);
            this.setup.authority.assertCurrent();
            const boundedPreparation = this.boundedPreparation;
            if (boundedPreparation) {
                const request = {
                    ...this.createRequest(seed, mutation),
                    preparationPolicy: boundedPreparation.preparationPolicy,
                };
                const response = requestProspectiveMutation(request, materializationSignal);
                return this.admitSequenceResponse(
                    response,
                    materializationSignal,
                    mutation,
                    boundedPreparation.ownedPath
                );
            }
            const response = requestProspectiveMutation(this.createRequest(seed, mutation), materializationSignal);
            return response
                .then((result) => {
                    this.adoptWorkerResult(result);
                    return undefined;
                })
                .catch((error: unknown) => {
                    this.releaseClone();
                    throw error;
                });
        } catch (error) {
            this.releaseClone();
            throw error;
        }
    }

    private settleCloneForMaterialization(): void {
        if (this.cloneConsumed) {
            throw new Error('Prospective clone has already settled');
        }
        this.cloneConsumed = true;
        try {
            this.setup.authority.assertCurrent();
            if (this.boundedPreparation && !this.admittedSequence) {
                throw new Error('Prospective mutation Worker has not completed');
            }
        } catch (error) {
            if (this.boundedPreparation) {
                this.controller.abort(error);
            }
            this.releaseClone();
            throw error;
        }
    }

    private materializeWorkerResult(): Doc<TDoc> {
        const workerResult = this.workerResult;
        const candidate = this.candidate;
        if (!workerResult || !candidate) {
            this.releaseClone();
            throw new Error('Prospective mutation Worker has not completed');
        }
        this.workerResult = undefined;
        this.candidate = undefined;
        return adoptProspectiveMutationChanges({
            candidate,
            doc: this.setup.doc,
            result: workerResult,
            actor: this.actor,
            previousHeads: this.previousHeads,
            message: this.setup.input.message,
            key: this.setup.input.canonicalMutation?.key,
            assertCurrent: this.setup.authority.assertCurrent,
            releaseClone: () => this.releaseClone(),
        });
    }

    private materializeLocal(): Doc<TDoc> {
        const candidate = this.candidate;
        if (!candidate) {
            throw new Error('Prospective clone is unavailable');
        }
        let updated: Doc<TDoc>;
        try {
            updated = applyChangeMessage(candidate, this.setup.input.changeFn, this.setup.input.message);
        } catch (error) {
            this.releaseClone();
            throw error;
        }
        this.candidate = undefined;
        try {
            this.setup.authority.assertCurrent();
        } catch (error) {
            free(updated);
            throw error;
        }
        return updated;
    }

    private materializeUpdated(): Doc<TDoc> {
        if (this.admittedSequence) {
            const admitted = this.admittedSequence;
            this.admittedSequence = undefined;
            this.releaseClone();
            return admitted;
        }
        if (this.workerRequested) {
            return this.materializeWorkerResult();
        }
        return this.materializeLocal();
    }

    private matchesPublicationSlots(input: PublishPreparedInput<TDoc>, preparedChange: boolean): boolean {
        const localSlots = this.setup.input.localSlots;
        if (preparedChange) {
            return localSlots?.every((key) => input.localSlots?.includes(key)) ?? true;
        }
        const sameLength = input.localSlots?.length === localSlots?.length;
        if (!sameLength) {
            return false;
        }
        return localSlots?.every((key, index) => input.localSlots?.[index] === key) ?? true;
    }

    private assertPublicationInput(input: PublishPreparedInput<TDoc>): void {
        const sameInput =
            input.id === this.setup.input.id &&
            input.message === this.setup.input.message &&
            input.snapshotTransaction === this.setup.input.snapshotTransaction;
        const slotsMatch = this.matchesPublicationSlots(input, input.preparedCandidateChangeFn !== undefined);
        if (!sameInput || !slotsMatch) {
            throw new Error('Prospective candidate publication input changed');
        }
    }

    private applyPreparedChangeFn(control: PreparedCandidateControl<TDoc>, input: PublishPreparedInput<TDoc>): void {
        const changeFn = input.preparedCandidateChangeFn;
        if (!changeFn) {
            return;
        }
        const message = this.setup.input.message;
        if (message) {
            control.updated = change(control.updated, { message }, changeFn);
        } else {
            control.updated = change(control.updated, changeFn);
        }
    }

    private publishPreparedCandidate(
        prepared: PreparedProspectiveMutation<TDoc>,
        input: PublishPreparedInput<TDoc>,
        control: PreparedCandidateControl<TDoc>
    ): void {
        if (control.consumed || !this.setup.dependencies.preparedCandidates.has(prepared)) {
            throw new Error('Prospective candidate has already settled');
        }
        control.consumed = true;
        this.setup.dependencies.preparedCandidates.delete(prepared);
        try {
            this.assertPublicationInput(input);
            this.setup.authority.assertCurrent();
            this.applyPreparedChangeFn(control, input);
            this.setup.authority.assertCurrent();
            input.validation.validateDocument(control.updated);
            this.setup.authority.assertCurrent();
            input.validation.beforePublication();
            this.setup.authority.assertCurrent();
            this.setup.dependencies.captureBeforeMutation(this.setup.input.id, this.setup.input.snapshotTransaction);
            control.published = true;
            this.setup.dependencies.publishMutation({
                id: this.setup.input.id,
                updated: control.updated,
                previousHeads: this.previousHeads,
                localSlots: input.localSlots,
                publicationObserver: input.validation,
            });
        } finally {
            releaseUnpublished(control);
        }
    }

    private createPreparedCandidate(updated: Doc<TDoc>): PreparedProspectiveMutation<TDoc> {
        const control: PreparedCandidateControl<TDoc> = {
            updated,
            consumed: false,
            published: false,
            released: false,
        };
        const prepared: PreparedProspectiveMutation<TDoc> = {
            isCurrent: () => !control.consumed && this.setup.authority.isCurrent(),
            discard: () => {
                control.consumed = true;
                this.setup.dependencies.preparedCandidates.delete(prepared);
                releaseUnpublished(control);
            },
            publish: (publishInput) => {
                this.publishPreparedCandidate(prepared, publishInput, control);
            },
        };
        this.setup.dependencies.preparedCandidates.add(prepared);
        return prepared;
    }

    private materializePrepared(): PreparedProspectiveMutation<TDoc> {
        this.settleCloneForMaterialization();
        const updated = this.materializeUpdated();
        return this.createPreparedCandidate(updated);
    }

    toHandle(): ProspectiveCloneHandle<TDoc> {
        return {
            requestMaterialization: this.requestMaterialization,
            isCurrent: (): boolean => !this.cloneConsumed && this.setup.authority.isCurrent(),
            discard: (): void => {
                this.cloneConsumed = true;
                this.controller.abort();
                this.workerResult = undefined;
                this.releaseClone();
            },
            materialize: (): PreparedProspectiveMutation<TDoc> => this.materializePrepared(),
        };
    }
}

export function createProspectiveClone<TDoc>(setup: ProspectiveCloneSetup<TDoc>): ProspectiveCloneHandle<TDoc> {
    return new ProspectiveClone(setup).toHandle();
}
