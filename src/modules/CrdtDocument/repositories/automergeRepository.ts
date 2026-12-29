import { type ChangeFn } from '@automerge/automerge';

import { type CanonicalStorageSlotMutation } from '#/infra/store/storage/applyCanonicalStorageSlotMutation';
import { type AutomergeStoragePreparationOptions } from '#/infra/store/storage/createAutomergeStorage';

import { type DocId } from '../models/CrdtDocumentTypes';

import { createAutomergeRepository } from './automergeRepository/createAutomergeRepository';
import { type AnyDoc, type ProspectiveValidation } from './automergeRepository/types';

const { publicOperations, changeDocument, cloneMutation } = createAutomergeRepository();

/**
 * Singleton repository managing all live Automerge documents for the current project.
 *
 * This is the central CRDT state holder. All mutations flow through `changeDoc()`,
 * which triggers the projection bridge to update existing stores.
 */
export const automergeRepository = {
    ...publicOperations,

    /**
     * Apply a mutation to a document.
     * This is the primary mutation entry point — all CRDT writes go through here.
     *
     * @param message - Optional semantic message attached to the Automerge change.
     *   Used for history inspection (`getHistory()` returns this in `DecodedChange.message`).
     * @param localSlots - Document keys a local CRDT-backed store wrote in this
     *   change. Supplying them marks the change as locally originated and lets
     *   the projection bridge skip re-reading slots the writer already owns
     *   (audit CC-1). Omit for every document-origin write.
     */
    changeDoc<TDoc = AnyDoc>(
        id: DocId,
        changeFn: ChangeFn<TDoc>,
        message?: string,
        snapshotTransaction?: object,
        localSlots?: readonly string[],
        prospectiveValidation?: ProspectiveValidation<TDoc>,
        beforeChange?: (document: Readonly<TDoc>) => void
    ): void {
        changeDocument({
            id,
            changeFn,
            message,
            snapshotTransaction,
            localSlots,
            prospectiveValidation,
            beforeChange,
        });
    },

    /** Only publication installs a privately materialized same-actor candidate. */
    cloneProspectiveMutation<TDoc = AnyDoc>(
        id: DocId,
        changeFn: ChangeFn<TDoc>,
        message?: string,
        snapshotTransaction?: object,
        localSlots?: readonly string[],
        canonicalMutation?: CanonicalStorageSlotMutation,
        preparationOptions?: AutomergeStoragePreparationOptions
    ) {
        return cloneMutation({
            id,
            changeFn,
            message,
            snapshotTransaction,
            localSlots,
            canonicalMutation,
            preparationOptions,
        });
    },
};

export type { DecodedBundle, ActiveRootInstallation, CrdtChangeHint } from './automergeRepository/types';
