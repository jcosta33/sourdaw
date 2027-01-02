import { isImportedSampleId as matchesImportedSampleId } from '../models/isImportedSampleId';

export function isImportedSampleId(id: string): boolean {
    return matchesImportedSampleId(id);
}
