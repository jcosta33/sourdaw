export function isImportedSampleId(id: string): boolean {
    return /^imported:[a-zA-Z0-9-]+$/.test(id);
}
