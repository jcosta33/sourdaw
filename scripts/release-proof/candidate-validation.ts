import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';

import { readReleaseInventory, type ReleaseInventory } from '../checkReleaseInventory.ts';
import { ELECTRON_RUNTIME_CONTRACT, type ElectronRuntimeContract } from '../electronRuntimeContract.ts';
import { DesktopDmgCleanupError, mountDesktopDmg } from '../releaseProofDesktopPair.ts';

import { gitRevision } from './assembly-git.ts';
import { listFiles, readJsonForValidation } from './candidate-inspection.ts';
import { candidateSnapshotBudget, releaseProofFileReader } from './candidate-snapshots.ts';
import {
    PROOF_FILE,
    SCHEMA_VERSION,
    type CandidateSnapshotBudget,
    type JsonRecord,
    type ReleaseProofFileReader,
    type ReleaseProofOptions,
} from './contracts.ts';
import { validateDesktop } from './desktop-validation.ts';
import { directoryIdentity } from './directory-identity.ts';
import { validateSourceManifest, validateWebManifest } from './manifest-validation.ts';
import { containedRealPath, safeRelativePath } from './paths.ts';
import { isRecord, sameValue } from './primitives.ts';
import { removeOwnedPath } from './publication-safety.ts';

type CandidateCensusMaps = {
    buildInputs?: Record<string, string>;
    webFiles?: Record<string, string>;
};

function addCensusPath(value: unknown, label: string, expected: Set<string>, errors: string[]): void {
    const path = safeRelativePath(value, label, errors);
    if (path !== undefined) {
        expected.add(path);
    }
}

type CensusProofSections = {
    desktop: JsonRecord | undefined;
    source: JsonRecord | undefined;
    web: JsonRecord | undefined;
};

function censusProofSections(proof: JsonRecord): CensusProofSections {
    return {
        desktop: isRecord(proof.desktop) ? proof.desktop : undefined,
        source: isRecord(proof.source) ? proof.source : undefined,
        web: isRecord(proof.web) ? proof.web : undefined,
    };
}

function addSourceCensusPaths(source: JsonRecord | undefined, expected: Set<string>, errors: string[]): void {
    for (const [value, label] of [
        [source?.archivePath, 'source.archivePath'],
        [source?.manifestPath, 'source.manifestPath'],
        [source?.commitPath, 'source.commitPath'],
    ] as const) {
        addCensusPath(value, label, expected, errors);
    }
}

function addWebCensusPaths(web: JsonRecord | undefined, expected: Set<string>, errors: string[]): void {
    for (const [value, label] of [
        [web?.archivePath, 'web.archivePath'],
        [web?.manifestPath, 'web.manifestPath'],
    ] as const) {
        addCensusPath(value, label, expected, errors);
    }
}

function addWebContentsCensusPaths(
    web: JsonRecord | undefined,
    maps: CandidateCensusMaps,
    expected: Set<string>,
    errors: string[]
): void {
    const contents = safeRelativePath(web?.contentsPath, 'web.contentsPath', errors);
    if (contents !== undefined && maps.webFiles !== undefined) {
        for (const path of Object.keys(maps.webFiles)) {
            expected.add(posix.join(contents, path));
        }
    }
}

function addDesktopCensusPaths(desktop: JsonRecord | undefined, expected: Set<string>, errors: string[]): void {
    for (const [value, label] of [
        [desktop?.artifactPath, 'desktop.artifactPath'],
        [desktop?.dmgPath, 'desktop.dmgPath'],
        [desktop?.contentsManifestPath, 'desktop.contentsManifestPath'],
        [desktop?.runtimeManifestPath, 'desktop.runtimeManifestPath'],
        [desktop?.electronSourcePath, 'desktop.electronSourcePath'],
        [desktop?.electronCommitPath, 'desktop.electronCommitPath'],
        [desktop?.ffmpegSourcePath, 'desktop.ffmpegSourcePath'],
        [desktop?.ffmpegCommitPath, 'desktop.ffmpegCommitPath'],
        [desktop?.ffmpegBuildPath, 'desktop.ffmpegBuildPath'],
    ] as const) {
        addCensusPath(value, label, expected, errors);
    }
}

function addDesktopBuildInputCensusPaths(
    desktop: JsonRecord | undefined,
    maps: CandidateCensusMaps,
    expected: Set<string>,
    errors: string[]
): void {
    const buildInputs = safeRelativePath(desktop?.buildInputsPath, 'desktop.buildInputsPath', errors);
    if (buildInputs !== undefined && maps.buildInputs !== undefined) {
        for (const path of Object.keys(maps.buildInputs)) {
            expected.add(posix.join(buildInputs, path));
        }
    }
}

function validateCandidateCensus(
    candidate: string,
    proof: JsonRecord,
    maps: CandidateCensusMaps,
    errors: string[]
): void {
    const expected = new Set<string>([PROOF_FILE]);
    const sections = censusProofSections(proof);
    addSourceCensusPaths(sections.source, expected, errors);
    addWebCensusPaths(sections.web, expected, errors);
    addDesktopCensusPaths(sections.desktop, expected, errors);
    addWebContentsCensusPaths(sections.web, maps, expected, errors);
    addDesktopBuildInputCensusPaths(sections.desktop, maps, expected, errors);

    const actual = listFiles(candidate, 'release candidate', errors);
    if (!sameValue(actual, [...expected].sort())) {
        errors.push('release candidate file census contains missing or unreferenced files');
    }
}

function resolveReleaseInventory(options: ReleaseProofOptions, errors: string[]): ReleaseInventory | undefined {
    try {
        return options.releaseInventory ?? (options.releaseInventoryReader ?? readReleaseInventory)(options.root);
    } catch (error) {
        errors.push(error instanceof Error ? error.message : 'release inventory cannot be read safely');
        return undefined;
    }
}

function validateExpectedRevisionCheckout(options: ReleaseProofOptions, errors: string[]): void {
    if (!/^[0-9a-f]{40}$/u.test(options.expectedRevision)) {
        errors.push('expected revision must be a 40-character Git SHA');
    }
    try {
        if (gitRevision(options.root) !== options.expectedRevision) {
            errors.push('release proof validation checkout HEAD does not match the expected revision');
        }
        const status = execFileSync('git', ['status', '--porcelain'], { cwd: options.root, encoding: 'utf8' });
        if (status.trim() !== '') {
            errors.push('release proof validation requires a clean worktree');
        }
    } catch {
        errors.push('release proof validation checkout identity could not be verified');
    }
}

function hasCandidateDirectory(candidate: string, errors: string[]): boolean {
    if (!existsSync(candidate) || !lstatSync(candidate).isDirectory()) {
        errors.push('release proof candidate directory is missing');
        return false;
    }
    return true;
}

function readProofDocument(
    candidate: string,
    fileReader: ReleaseProofFileReader,
    snapshotBudget: CandidateSnapshotBudget,
    errors: string[]
): JsonRecord | undefined {
    const proofPath = resolve(candidate, PROOF_FILE);
    if (
        !existsSync(proofPath) ||
        !lstatSync(proofPath).isFile() ||
        containedRealPath(candidate, proofPath, PROOF_FILE, errors) === undefined
    ) {
        errors.push(`${PROOF_FILE}: file is missing or unsafe`);
        return undefined;
    }
    return readJsonForValidation(candidate, proofPath, PROOF_FILE, errors, fileReader, snapshotBudget);
}

function validateProofIdentity(proof: JsonRecord, expectedRevision: string, errors: string[]): void {
    if (proof.schemaVersion !== SCHEMA_VERSION) {
        errors.push(`release proof schemaVersion must be ${String(SCHEMA_VERSION)}`);
    }
    if (proof.sourceRevision !== expectedRevision) {
        errors.push('release proof sourceRevision does not match the exact candidate revision');
    }
}

function validateProofReferences(proof: JsonRecord, errors: string[]): void {
    const referencedPaths = [
        isRecord(proof.source) ? proof.source.archivePath : undefined,
        isRecord(proof.source) ? proof.source.manifestPath : undefined,
        isRecord(proof.source) ? proof.source.commitPath : undefined,
        isRecord(proof.web) ? proof.web.archivePath : undefined,
        isRecord(proof.web) ? proof.web.contentsPath : undefined,
        isRecord(proof.web) ? proof.web.manifestPath : undefined,
        isRecord(proof.desktop) ? proof.desktop.artifactPath : undefined,
        isRecord(proof.desktop) ? proof.desktop.dmgPath : undefined,
        isRecord(proof.desktop) ? proof.desktop.contentsManifestPath : undefined,
        isRecord(proof.desktop) ? proof.desktop.runtimeManifestPath : undefined,
        isRecord(proof.desktop) ? proof.desktop.electronSourcePath : undefined,
        isRecord(proof.desktop) ? proof.desktop.electronCommitPath : undefined,
        isRecord(proof.desktop) ? proof.desktop.ffmpegSourcePath : undefined,
        isRecord(proof.desktop) ? proof.desktop.ffmpegCommitPath : undefined,
        isRecord(proof.desktop) ? proof.desktop.ffmpegBuildPath : undefined,
        isRecord(proof.desktop) ? proof.desktop.buildInputsPath : undefined,
    ].filter((value): value is string => typeof value === 'string');
    if (referencedPaths.includes(PROOF_FILE)) {
        errors.push('release proof cannot hash or contain itself');
    }
    if (new Set(referencedPaths).size !== referencedPaths.length) {
        errors.push('release proof paths must be unique');
    }
}

async function validateProofSections(
    options: ReleaseProofOptions,
    proof: JsonRecord,
    runtimeContract: ElectronRuntimeContract,
    releaseInventory: ReleaseInventory | undefined,
    errors: string[],
    snapshotRoot: string,
    snapshotBudget: CandidateSnapshotBudget,
    fileReader: ReleaseProofFileReader
): Promise<CandidateCensusMaps> {
    await validateSourceManifest(
        options.candidate,
        proof,
        options.expectedRevision,
        errors,
        snapshotRoot,
        snapshotBudget,
        fileReader
    );
    if (releaseInventory === undefined) {
        return {};
    }
    const webFiles = validateWebManifest(
        options.root,
        options.candidate,
        proof,
        options.expectedRevision,
        errors,
        releaseInventory,
        snapshotRoot,
        snapshotBudget,
        fileReader
    );
    const buildInputs = await validateDesktop(
        options.root,
        options.candidate,
        proof,
        options.expectedRevision,
        errors,
        runtimeContract,
        releaseInventory,
        snapshotRoot,
        snapshotBudget,
        fileReader,
        options.dmgMount ?? mountDesktopDmg
    );
    return { buildInputs, webFiles };
}

export async function validateReleaseProof(options: ReleaseProofOptions): Promise<string[]> {
    const errors: string[] = [];
    const runtimeContract = options.runtimeContract ?? ELECTRON_RUNTIME_CONTRACT;
    const releaseInventory = resolveReleaseInventory(options, errors);
    validateExpectedRevisionCheckout(options, errors);
    if (!hasCandidateDirectory(options.candidate, errors)) {
        return errors;
    }
    const fileReader = options.fileReader ?? releaseProofFileReader;
    const snapshotBudget = candidateSnapshotBudget(fileReader);
    const proof = readProofDocument(options.candidate, fileReader, snapshotBudget, errors);
    if (proof === undefined) {
        return errors;
    }
    validateProofIdentity(proof, options.expectedRevision, errors);
    validateProofReferences(proof, errors);
    const snapshotRoot = mkdtempSync(join(tmpdir(), 'sourdaw-release-proof-snapshot-'));
    const snapshotRootIdentity = directoryIdentity(snapshotRoot);
    let preserveSnapshot = false;
    try {
        const sections = await validateProofSections(
            options,
            proof,
            runtimeContract,
            releaseInventory,
            errors,
            snapshotRoot,
            snapshotBudget,
            fileReader
        );
        validateCandidateCensus(options.candidate, proof, sections, errors);
        return errors;
    } catch (error) {
        if (!(error instanceof DesktopDmgCleanupError)) {
            throw error;
        }
        preserveSnapshot = true;
        errors.push(error.message);
        return errors;
    } finally {
        if (!preserveSnapshot) {
            const cleanup = removeOwnedPath(snapshotRoot, snapshotRootIdentity);
            if (cleanup.state === 'preserved') {
                errors.push(`release proof validation snapshot replacement preserved at ${cleanup.path}`);
            }
        }
    }
}
