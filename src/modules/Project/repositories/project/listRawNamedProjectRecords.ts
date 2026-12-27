import { NAMED_PROJECT_KEY_PREFIX } from '../../models/ProjectData';

import { storageSupport } from './storageSupport';

export type RawNamedProjectRecord = {
    readonly key: string;
    readonly value: unknown;
};

export async function listRawNamedProjectRecords(): Promise<readonly RawNamedProjectRecord[]> {
    const records = await storageSupport.listIndexedDbRecords();
    const namedRecords: RawNamedProjectRecord[] = [];

    for (const record of records) {
        if (typeof record.key !== 'string' || !record.key.startsWith(NAMED_PROJECT_KEY_PREFIX)) {
            continue;
        }
        namedRecords.push({ key: record.key, value: record.value });
    }

    return namedRecords;
}
