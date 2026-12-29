export const WARNING_CENSUS_PATH: string;
export const WARNING_RULES: readonly string[];
export const WARNING_CLASSIFICATIONS: readonly string[];
export const WARNING_REFERENCE_FORMS: readonly string[];
export type WarningReferenceForm =
    | 'import'
    | 'type-import'
    | 'export'
    | 'type-export'
    | 'dynamic-import'
    | 'type-import-node'
    | 'require'
    | 'import-equals'
    | 'worker-url'
    | 'glob'
    | 'vite-query'
    | 'test-mock';
export type WarningSourceKind = 'production' | 'test' | 'generated';
export type WarningClassification = 'runtime' | 'type-only' | 'test-only' | 'generated' | 'truly-absent';
export type WarningReference = {
    from: string;
    to: string | null;
    specifier: string;
    form: WarningReferenceForm;
    sourceKind: WarningSourceKind;
};
export type WarningEvidence = { file: string; reference: WarningReferenceForm };
export type WarningRow = {
    type: string;
    from: string;
    to: string;
    unresolvedTo?: string;
    rule: { severity: string; name: string };
};
export type WarningCensusRow = {
    type: 'module' | 'dependency';
    from: string;
    to: string;
    rule: { severity: 'warn'; name: 'no-orphans' | 'peer-deps-used' };
    classification: WarningClassification;
    evidence: WarningEvidence[];
};
export function collectWarningReferences(input: {
    sourceFiles: readonly string[];
    candidateFiles?: readonly string[];
    readSource: (repoPath: string) => string;
    resolveSpecifier: (specifier: string, fromRepoPath: string) => string | null;
}): WarningReference[];
export function selectWarningReferenceSources(input: {
    warnings: readonly WarningRow[];
    sourceFiles: readonly string[];
    readSource: (repoPath: string) => string;
}): string[];
export function classifyWarningRows(input: {
    warnings: readonly WarningRow[];
    references: readonly WarningReference[];
}): WarningCensusRow[];
export function judgeWarningCensus(input: {
    current: readonly WarningCensusRow[];
    known: readonly WarningCensusRow[];
}): {
    novel: WarningCensusRow[];
    stale: WarningCensusRow[];
    changed: { known: WarningCensusRow; current: WarningCensusRow }[];
    ok: boolean;
};
export function parseWarningCensus(text: string): WarningCensusRow[];
export function warningCensusText(rows: readonly WarningCensusRow[]): string;
