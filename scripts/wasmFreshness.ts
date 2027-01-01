#!/usr/bin/env node
/**
 * The required PR WASM freshness check: rebuild only the packages whose inputs
 * changed against the PR merge-base, then compare the generated output with the
 * committed artifacts.
 *
 * Selection reads both the changed paths and the per-package input closures
 * from Git objects. It never reads crate-source hashes from the manifest; the
 * manifest is a pure record of the artifacts and toolchain pins. Freshness is
 * proven here by regenerating the affected packages with the pinned toolchain
 * and requiring the working tree to stay unchanged.
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync, realpathSync } from 'node:fs';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { generators, selectWasmPackagesForRebuild, sharedInputs } from './hostedWasmArtifacts.ts';
import {
    admitHostedWasmCheckouts,
    loadHostedWasmSourceContext,
    type HostedWasmSourceContext,
} from './hostedWasmSourceContext.ts';
import { wasmArtifacts, type WasmPackageSpec } from './wasm-artifacts.ts';

const manifestPath = 'public/wasm/manifest.json';
const shaPattern = /^[a-f0-9]{40}$/;

/**
 * Every path whose change can make the plan select or refuse a package: the shared generation
 * inputs, each generator, the generated public/worklet output trees, the committed manifest, the
 * workspace manifest and lockfile the closure hash reads, and every crate in a package's
 * path-dependency closure.
 */
export function hostedWasmTriggerPaths(): string[] {
    const crateDirs = new Set(wasmArtifacts.packages.flatMap((spec) => wasmArtifacts.pathDepClosure(spec.crateDir)));
    return [
        ...sharedInputs,
        ...Object.values(generators),
        relative(wasmArtifacts.repoRoot, wasmArtifacts.manifestPath),
        'Cargo.toml',
        'Cargo.lock',
        'public/wasm/**',
        'src/modules/AudioEngine/wasm/**',
        ...Array.from(crateDirs, (dir) => `${dir}/**`),
    ].sort();
}

/**
 * Inputs for the required PR WASM freshness check: the same path set, plus the validation helper
 * and its pinned-toolchain installer so a change to the check always runs it.
 */
export function wasmFreshnessTriggerPaths(): string[] {
    return [
        ...new Set([...hostedWasmTriggerPaths(), 'scripts/wasmFreshness.ts', 'scripts/ensurePinnedRustToolchain.sh']),
    ].sort();
}

export type StaleWasmArtifact = {
    packageId: string | null;
    path: string;
};

function packageSpec(id: string): WasmPackageSpec {
    const spec = wasmArtifacts.packages.find((candidate) => candidate.id === id);
    if (spec === undefined) {
        throw new Error(`Unknown WASM package: ${id}`);
    }
    return spec;
}

/**
 * The changed paths after regeneration, attributed to their package. The shared
 * manifest has no single owner; any other unexpected path is reported too.
 */
export function staleWasmArtifacts(input: {
    selected: readonly string[];
    changedPaths: readonly string[];
}): StaleWasmArtifact[] {
    const owners = new Map<string, string>();
    for (const id of input.selected) {
        for (const artifact of packageSpec(id).artifacts) {
            owners.set(artifact, id);
        }
    }
    return Array.from(new Set(input.changedPaths))
        .map((path) => ({ packageId: owners.get(path) ?? null, path }))
        .sort((left, right) => left.path.localeCompare(right.path));
}

export function formatStaleWasmArtifacts(
    stale: readonly StaleWasmArtifact[],
    selected: readonly string[],
    headSha: string
): string {
    const routes = [
        'The canonical WASM artifacts are the Ubuntu-hosted build; all four packages have a matching',
        '`pnpm wasm:*` script. Rebuild on the same Ubuntu platform as the required freshness job, then run',
        '`pnpm wasm:manifest`. A local macOS rebuild alone cannot prove byte freshness. Commit the regenerated',
        'files and run `pnpm wasm:verify` after staging.',
    ];
    const lines = [
        `✗ WASM artifacts are stale after rebuilding ${selected.join(', ')} from ${headSha}:`,
        ...stale.map(({ packageId, path }) => `  • ${packageId === null ? path : `${packageId}: ${path}`}`),
        '',
        ...routes,
    ];
    if (stale.some(({ path }) => path === manifestPath)) {
        lines.push('', `${manifestPath} is a shared generated file; do not edit it by hand.`);
    }
    return lines.join('\n');
}

type Capture = (command: string, args: string[]) => string;

function captureAt(root: string): Capture {
    return (command, args) => execFileSync(command, args, { cwd: root, encoding: 'utf8' }).trimEnd();
}

function changedWorktreePaths(capture: Capture): string[] {
    return [
        capture('git', ['diff', '--name-only', '-z', 'HEAD']),
        capture('git', ['ls-files', '--others', '--exclude-standard', '-z']),
    ].flatMap((output) => output.split('\0').filter(Boolean));
}

function writePins(
    toolkit: Pick<HostedWasmSourceContext['toolkit'], 'rustToolchainChannel' | 'pinnedToolchain'> = wasmArtifacts
): void {
    const output = process.env.GITHUB_OUTPUT;
    if (!output) {
        throw new Error('Missing GitHub step output path');
    }
    appendFileSync(
        output,
        `rust-toolchain=${toolkit.rustToolchainChannel()}\nwasm-pack=${toolkit.pinnedToolchain.wasmPack}\n`
    );
}

function check(root = wasmArtifacts.repoRoot): void {
    const { BASE_SHA: base, HEAD_SHA: head } = process.env;
    if (!base || !head || !shaPattern.test(base) || !shaPattern.test(head)) {
        throw new Error('WASM freshness check requires immutable BASE_SHA and HEAD_SHA revisions');
    }
    const capture = captureAt(root);
    if (capture('git', ['rev-parse', 'HEAD']) !== head) {
        throw new Error('WASM freshness check requires a checkout of the PR head');
    }
    if (changedWorktreePaths(capture).length > 0) {
        throw new Error('WASM freshness check requires a clean source checkout');
    }
    const mergeBase = capture('git', ['merge-base', base, head]);
    if (!shaPattern.test(mergeBase)) {
        throw new Error('Cannot resolve the PR merge base');
    }
    const changedPaths = capture('git', ['diff', '--name-only', '-z', mergeBase, head]).split('\0').filter(Boolean);
    const closureChanged = wasmArtifacts.changedWasmCrateClosures(mergeBase, head, root);
    const selected = selectWasmPackagesForRebuild(
        { changedPaths, closureChanged },
        wasmArtifacts.packages.map((spec) => spec.id)
    );
    if (selected.length === 0) {
        console.log(`No WASM inputs changed between ${mergeBase} and ${head}; nothing to rebuild.`);
        return;
    }

    console.log(`Rebuilding ${selected.join(', ')} from ${head}`);
    for (const id of selected) {
        const script = packageSpec(id).buildScript;
        console.log(`Running pnpm ${script}`);
        execFileSync('pnpm', [script], { cwd: root, stdio: 'inherit' });
    }
    execFileSync('pnpm', ['wasm:manifest'], { cwd: root, stdio: 'inherit' });
    execFileSync('pnpm', ['wasm:verify'], { cwd: root, stdio: 'inherit' });

    const regenerated = changedWorktreePaths(capture);
    const stale = staleWasmArtifacts({ selected, changedPaths: regenerated });
    if (stale.length === 0) {
        console.log(`✓ WASM artifacts match a rebuild of ${selected.join(', ')} from ${head}.`);
        return;
    }
    console.error(formatStaleWasmArtifacts(stale, selected, head));
    process.exitCode = 1;
}

async function main(): Promise<void> {
    const mode = process.argv[2];
    if ((mode !== 'check' && mode !== 'pins') || (process.argv.length !== 3 && process.argv.length !== 5)) {
        throw new Error('Usage: wasmFreshness.ts check|pins [--source <absolute-path>]');
    }
    if (process.argv.length === 3) {
        if (mode === 'pins') {
            writePins();
        } else {
            check();
        }
        return;
    }
    const sourceRoot = process.argv[4];
    const { BASE_SHA: base, HEAD_SHA: head, WORKFLOW_SHA: workflow } = process.env;
    if (
        process.argv[3] !== '--source' ||
        !sourceRoot ||
        !base ||
        !head ||
        !workflow ||
        !shaPattern.test(base) ||
        !shaPattern.test(head) ||
        !shaPattern.test(workflow)
    ) {
        throw new Error('Control mode requires --source and immutable BASE_SHA, HEAD_SHA and WORKFLOW_SHA');
    }
    const admitted = admitHostedWasmCheckouts({
        controlRoot: wasmArtifacts.repoRoot,
        sourceRoot,
        workflowSha: workflow,
        sourceSha: head,
    });
    const source = await loadHostedWasmSourceContext(admitted.sourceRoot);
    if (mode === 'pins') {
        writePins(source.toolkit);
    } else {
        check(source.root);
    }
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
    await main();
}
