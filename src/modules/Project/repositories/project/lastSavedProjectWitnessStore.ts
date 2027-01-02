import { storageSupport } from './storageSupport';

const KEY_PREFIX = 'sourdaw:saved-project-witness:';
const VERSION = 1;

function recordKey(projectId: string): string {
    return `${KEY_PREFIX}${projectId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readSavedProjectWitness(projectId: string): Promise<string | null> {
    if (!projectId) {
        return null;
    }
    const raw = await storageSupport.getIndexedDb(recordKey(projectId));
    if (raw === null) {
        return null;
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return null;
    }

    if (!isRecord(parsed)) {
        return null;
    }
    if (
        parsed.version !== VERSION ||
        parsed.projectId !== projectId ||
        typeof parsed.witness !== 'string' ||
        parsed.witness.length === 0
    ) {
        return null;
    }
    return parsed.witness;
}

async function writeSavedProjectWitness(projectId: string, witness: string): Promise<void> {
    await storageSupport.putIndexedDb(recordKey(projectId), JSON.stringify({ version: VERSION, projectId, witness }));
}

async function removeSavedProjectWitness(projectId: string): Promise<void> {
    await storageSupport.deleteIndexedDb(recordKey(projectId));
}

export const lastSavedProjectWitnessStore = {
    read: readSavedProjectWitness,
    write: writeSavedProjectWitness,
    remove: removeSavedProjectWitness,
};
