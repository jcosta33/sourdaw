import { awaitRequest, awaitTransaction } from '#/infra/storage/awaitIndexedDb';

import { isImportedSampleId } from '../../models/isImportedSampleId';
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

function validMetadata(value: unknown): value is Omit<ImportedSample, 'source'> {
    if (!value || typeof value !== 'object') {
        return false;
    }
    return (
        'id' in value && typeof value.id === 'string' && isImportedSampleId(value.id) &&
        'filename' in value && validFilename(value.filename) &&
        'durationSeconds' in value && typeof value.durationSeconds === 'number' && Number.isFinite(value.durationSeconds) && value.durationSeconds > 0 &&
        'importedAt' in value && typeof value.importedAt === 'number' && Number.isSafeInteger(value.importedAt) && value.importedAt >= 0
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
                const store = tx.objectStore(IMPORTED_SAMPLES_STORE);
                const existing: IDBRequest<unknown[]> = store.getAll();
                existing.onsuccess = () => {
                    const rows: unknown[] = existing.result;
                    if (!rows.every(validRow)) {
                        tx.abort();
                        return;
                    }
                    const last = rows.reduce((latest, candidate) => Math.max(latest, candidate.importedAt), -1);
                    if (last >= Number.MAX_SAFE_INTEGER) {
                        tx.abort();
                        return;
                    }
                    try {
                        store.put({ ...row, importedAt: Math.max(row.importedAt, last + 1) });
                    } catch {
                        tx.abort();
                    }
                };
                await awaitTransaction(tx);
            } finally {
                db.close();
            }
        },
        async list(): Promise<ImportedSample[]> {
            const db = await openDb();
            try {
                const tx = db.transaction(IMPORTED_SAMPLES_STORE, 'readonly');
                const request: IDBRequest<unknown[]> = tx.objectStore(IMPORTED_SAMPLES_STORE).getAll();
                const [rows] = await Promise.all([awaitRequest(request), awaitTransaction(tx)]);
                if (!rows.every(validRow)) {
                    throw new Error('Invalid imported sample data');
                }
                return rows.sort((a, b) => a.importedAt - b.importedAt || a.id.localeCompare(b.id));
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
