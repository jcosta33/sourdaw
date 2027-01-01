import { AutomergeStorageTransactionValidationError } from './automergeStorageErrors';
import {
    AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY,
    type AutomergeStorageDocumentValidator,
    type AutomergeStorageMutationInput,
    type AutomergeStorageMutableDoc,
} from './automergeStorageProtocolTypes';

export type AutomergeStorageChangeFnInput = {
    mutations: readonly AutomergeStorageMutationInput[];
    validatesMaterialized: boolean;
    finishApplication: () => void;
    validateDocument?: AutomergeStorageDocumentValidator;
    publicationMetadata?: readonly unknown[];
};

export function createAutomergeStorageChangeFn(
    input: AutomergeStorageChangeFnInput
): (doc: AutomergeStorageMutableDoc) => void {
    const changedKeys = [...new Set(input.mutations.map((mutation) => mutation.key))];
    return (doc) => {
        const before = capturePublicationMetadata(doc, input.mutations, input.publicationMetadata);
        applyMutationBatch(doc, input.mutations);
        validateMaterializedDocument(doc, input.validatesMaterialized, input.validateDocument);
        applyPublicationMetadata({
            doc,
            mutations: input.mutations,
            before,
            publicationMetadata: input.publicationMetadata,
            changedKeys,
        });
        if (!input.validatesMaterialized) {
            input.finishApplication();
        }
    };
}

function capturePublicationMetadata(
    doc: AutomergeStorageMutableDoc,
    mutations: readonly AutomergeStorageMutationInput[],
    publicationMetadata: readonly unknown[] | undefined
): string[] | null {
    if (publicationMetadata === undefined && !Object.hasOwn(doc, AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY)) {
        return null;
    }
    return mutations.map(({ key }) => JSON.stringify({ present: Object.hasOwn(doc, key), value: doc[key] }));
}

function applyMutationBatch(
    doc: AutomergeStorageMutableDoc,
    mutations: readonly AutomergeStorageMutationInput[]
): void {
    for (const mutation of mutations) {
        if (mutation.isCurrent && !mutation.isCurrent()) {
            throw new Error('Automerge storage execution was invalidated before publication');
        }
        mutation.changeFn(doc);
    }
}

function validateMaterializedDocument(
    doc: AutomergeStorageMutableDoc,
    validatesMaterialized: boolean,
    validateDocument: AutomergeStorageDocumentValidator | undefined
): void {
    if (validatesMaterialized) {
        return;
    }
    const validationFailure = validateDocument?.(doc) ?? null;
    if (validationFailure) {
        throw new AutomergeStorageTransactionValidationError(validationFailure);
    }
}

function applyPublicationMetadata(input: {
    doc: AutomergeStorageMutableDoc;
    mutations: readonly AutomergeStorageMutationInput[];
    before: string[] | null;
    publicationMetadata: readonly unknown[] | undefined;
    changedKeys: readonly string[];
}): void {
    const { doc, mutations, before, publicationMetadata, changedKeys } = input;
    if (before === null) {
        return;
    }
    const changed = mutations.some(
        ({ key }, index) => before[index] !== JSON.stringify({ present: Object.hasOwn(doc, key), value: doc[key] })
    );
    if (!changed) {
        return;
    }
    if (changedKeys.includes(AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY)) {
        throw new Error('Publication metadata overlaps an action-owned document slot');
    }
    if (publicationMetadata === undefined) {
        delete doc[AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY];
        return;
    }
    doc[AUTOMERGE_STORAGE_PUBLICATION_EVIDENCE_KEY] = structuredClone(publicationMetadata);
}
