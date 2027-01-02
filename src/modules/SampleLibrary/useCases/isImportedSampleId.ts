import { isImportedSampleId as matchesImportedSampleId } from '../models/ImportedSampleIdentity';

export function isImportedSampleId(id: string): boolean {
    return matchesImportedSampleId(id);
}
