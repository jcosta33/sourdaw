import { awaitRequest, awaitTransaction } from '#/infra/storage/awaitIndexedDb';

import { isImportedSampleId } from '../../models/ImportedSampleIdentity';

import { IMPORTED_SAMPLES_STORE, openDb } from './helpers';

type ImportedSample = {
    id: string;
    filename: string;
    durationSeconds: number;
    importedAt: number;
    source: Blob;
};

function validFilename(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 1024;
}

function validDuration(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function validImportTime(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validMetadata(value: unknown): value is Omit<ImportedSample, 'source'> {
    if (!value || typeof value !== 'object') {
        return false;
    }
    return (
        'id' in value &&
        typeof value.id === 'string' &&
        isImportedSampleId(value.id) &&
        'filename' in value &&
        validFilename(value.filename) &&
        'durationSeconds' in value &&
        validDuration(value.durationSeconds) &&
        'importedAt' in value &&
        validImportTime(value.importedAt)
    );
}

function validRow(value: unknown): value is ImportedSample {
    return validMetadata(value) && 'source' in value && value.source instanceof Blob && value.source.size > 0;
}

export function createImportedSampleStorage() {
    return {
        async save(row: ImportedSample): Promise<void> {
            if (!validRow(row)) {
                throw new Error('Invalid imported sample');
            }
            const db = await openDb();
            try {
                const tx = db.transaction(IMPORTED_SAMPLES_STORE, 'readwrite');
                tx.objectStore(IMPORTED_SAMPLES_STORE).add(row);
                await awaitTransaction(tx);
            } finally {
                db.close();
            }
        },
        async list(): Promise<{ rows: ImportedSample[]; unreadableCount: number }> {
            const db = await openDb();
            try {
                const tx = db.transaction(IMPORTED_SAMPLES_STORE, 'readonly');
                const request: IDBRequest<unknown[]> = tx.objectStore(IMPORTED_SAMPLES_STORE).getAll();
                const [rows] = await Promise.all([awaitRequest(request), awaitTransaction(tx)]);
                const healthy = rows.filter(validRow);
                healthy.sort((a, b) => a.importedAt - b.importedAt || a.id.localeCompare(b.id));
                return { rows: healthy, unreadableCount: rows.length - healthy.length };
            } finally {
                db.close();
            }
        },
        async get(id: string): Promise<ImportedSample | null> {
            const db = await openDb();
            try {
                const tx = db.transaction(IMPORTED_SAMPLES_STORE, 'readonly');
                const request: IDBRequest<unknown> = tx.objectStore(IMPORTED_SAMPLES_STORE).get(id);
                const [row] = await Promise.all([awaitRequest(request), awaitTransaction(tx)]);
                if (row === undefined) {
                    return null;
                }
                if (!validRow(row) || row.id !== id) {
                    throw new Error('Invalid imported sample data');
                }
                return row;
            } finally {
                db.close();
            }
        },
        async remove(id: string): Promise<void> {
            const db = await openDb();
            try {
                const tx = db.transaction(IMPORTED_SAMPLES_STORE, 'readwrite');
                tx.objectStore(IMPORTED_SAMPLES_STORE).delete(id);
                await awaitTransaction(tx);
            } finally {
                db.close();
            }
        },
    };
}
