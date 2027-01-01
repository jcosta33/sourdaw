import type { SourceFile } from 'typescript';

type Rule = { severity: string; name: string };
type Step = string | { name: string; dependencyTypes?: string[] };
type Row = {
    type: string;
    from?: string;
    to?: string;
    rule?: Rule | string;
    members?: string[];
    cycle?: Step[];
    via?: Step[];
};
type ContractReexportRow = { type: 'contract-reexport'; from: string; to: string; rule: Rule };
type Finding = { file: string; line: number; reason: string };
type Cruise = {
    summary?: { violations?: Row[] };
    modules?: { source?: string; dependencies?: { resolved?: string }[] }[];
};
type Manifest = {
    tiers: { name: string; meaning: string; mayDependOn: string[] }[];
    modules: Record<string, { tier: string; reason: string }>;
    allowedCycles?: { name: string; members: string[]; reason: string; retiredBy: string }[];
    acceptedTierEdges?: { from: string; to: string; reason?: string }[];
};
type ModuleTierRow = { type: string; from?: string; to?: string; members?: string[] };
type WorkerRow = { type: string; from: string; to: string };
export function compareRows<T extends Row>({
    current,
    known,
}: {
    current: T[];
    known: T[];
}): { novel: T[]; stale: T[] };
export function collectCausalEdges(cruise: Cruise): Row[];
export function findMixedTypeValueExports(sourceText: string, fileName?: string): { file: string; line: number }[];
export function isModuleRootIndex(filePath: string): boolean;
export function isUseCaseBarrel(filePath: string): boolean;
export function findModelCasingFindings(filePaths: string[]): Finding[];
export function findContractReexportFindings(repositoryRoot?: string): ContractReexportRow[];
export function computeModuleTierRows(input: {
    edges: { from: string; to: string; example: string }[];
    manifest: Manifest;
}): { rows: ModuleTierRow[]; details: Map<string, string> };
export function judgeModuleTierRows(input: { rows: ModuleTierRow[]; manifest: Manifest }): {
    novel: ModuleTierRow[];
    stale: ModuleTierRow[];
};
export function computeWorkerSpawnRows(input: {
    files: { absolutePath: string; repoPath: string }[];
    sourceFileFor: (absolutePath: string) => SourceFile | undefined;
    repositoryRoot?: string;
}): { rows: WorkerRow[]; details: Map<string, string> };
export function findWorkerSpawnState(repositoryRoot?: string): { rows: WorkerRow[]; details: Map<string, string> };
export function findModuleTierState(
    repositoryRoot?: string,
    manifest?: Manifest
): { rows: ModuleTierRow[]; details: Map<string, string>; findings: Finding[] };
export function findStaticGuardFindings(repositoryRoot?: string): Finding[];
export function gateVerdict(
    name: string,
    cruise: Cruise | Row[],
    repositoryRoot?: string
): { current: Row[]; novel: Row[]; stale: Row[] };
export function validateWarningCensus(mainCruise: Cruise | null, repositoryRoot?: string): boolean;
export function moduleTiersVerdict(input: { rows: ModuleTierRow[]; manifest: Manifest }): {
    ok: boolean;
    novel: ModuleTierRow[];
    stale: ModuleTierRow[];
};
export function refusesBaselineWrite(name: string): boolean;
export function boundariesEnvironment(
    source?: NodeJS.ProcessEnv,
    execArgv?: readonly string[]
): { env: NodeJS.ProcessEnv; raised: boolean };
export function retainWarningViolations(cruise: Cruise | null | undefined): {
    summary: { violations: Row[] };
};
type HeapCeilingSpawnResult = {
    error?: Error;
    status: number | null;
    signal: NodeJS.Signals | null;
};
export function ensureHeapCeiling(options?: {
    env?: NodeJS.ProcessEnv;
    execArgv?: readonly string[];
    scriptPath?: string;
    argv?: readonly string[];
    spawn?: (
        command: string,
        args: readonly string[],
        options: { stdio: 'inherit'; env: NodeJS.ProcessEnv }
    ) => HeapCeilingSpawnResult;
    exit?: (code: number) => void;
    kill?: (pid: number, signal: NodeJS.Signals) => boolean | void;
}): void;
type CruiseSpawnResult = {
    error?: Error;
    status: number | null;
    signal: NodeJS.Signals | null;
    stdout?: string | null;
    stderr?: string | null;
};
type CruiseSpawn = (
    command: string,
    args: readonly string[],
    options: {
        cwd: string;
        encoding: 'utf8';
        env: NodeJS.ProcessEnv;
        maxBuffer: number;
        shell: false;
    }
) => CruiseSpawnResult;
type BoundaryGate = {
    baseline: string | null;
    config?: string;
    roots?: string[];
    static?: boolean;
    causal?: boolean;
};
export const gates: Record<string, BoundaryGate> & { tests: BoundaryGate };
export function runCruise(gate: { config?: string; roots?: string[] }, options?: { spawn?: CruiseSpawn }): Cruise;
