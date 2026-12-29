import { readFileSync, readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';

import { DEPENDENCY_LICENSE_REPORT_PATH } from '../dependencyLicenseReport.ts';
import { parseJsonWithUniqueKeys } from '../strictJson.ts';
import { wasmArtifacts, type WasmManifest } from '../wasm-artifacts.ts';

import { type DistributedWasmArtifactCensus, type SurfaceContract } from './contracts.ts';
import { fileSha256 } from './repository-read.ts';

const PUBLIC_WASM_ROOT = 'public/wasm';
const WASM_MANIFEST_PATH = `${PUBLIC_WASM_ROOT}/manifest.json`;
const AUDIO_ENGINE_WASM_MIRROR_ROOT = 'src/modules/AudioEngine/wasm';
const AUDIO_ENGINE_WASM_MIRROR_TEST_SOURCES = new Set([
    `${AUDIO_ENGINE_WASM_MIRROR_ROOT}/__tests__/dawDspCrustGates.spec.ts`,
    `${AUDIO_ENGINE_WASM_MIRROR_ROOT}/__tests__/dawDspCrustOversampling.spec.ts`,
    `${AUDIO_ENGINE_WASM_MIRROR_ROOT}/__tests__/dawDspFermenterAutomationOrdinals.spec.ts`,
    `${AUDIO_ENGINE_WASM_MIRROR_ROOT}/__tests__/dawDspGrinderAutomationLayout.spec.ts`,
    `${AUDIO_ENGINE_WASM_MIRROR_ROOT}/__tests__/dawDspGrinderNonfiniteRecovery.spec.ts`,
    `${AUDIO_ENGINE_WASM_MIRROR_ROOT}/__tests__/dawDspKneadPitchControls.spec.ts`,
    `${AUDIO_ENGINE_WASM_MIRROR_ROOT}/__tests__/dawDspToasterAutomation.spec.ts`,
    `${AUDIO_ENGINE_WASM_MIRROR_ROOT}/__tests__/dawDspToasterPadParamIds.spec.ts`,
]);

function filesRecursively(root: string, directory: string): string[] {
    const absoluteDirectory = resolve(root, directory);
    const files: string[] = [];
    const visit = (path: string): void => {
        for (const entry of readdirSync(path, { withFileTypes: true })) {
            const child = resolve(path, entry.name);
            if (entry.isDirectory()) {
                visit(child);
            } else if (entry.isFile()) {
                files.push(relative(root, child).replaceAll('\\', '/'));
            } else {
                throw new Error(`distributed WASM artifact census cannot inspect ${relative(root, child)}`);
            }
        }
    };
    visit(absoluteDirectory);
    return files.sort();
}

function assertExactArtifactCensus(label: string, actual: string[], expected: string[]): void {
    const actualSet = new Set(actual);
    const expectedSet = new Set(expected);
    const unexpected = actual.filter((path) => !expectedSet.has(path));
    const missing = expected.filter((path) => !actualSet.has(path));
    if (unexpected.length > 0) {
        throw new Error(`${label} has unexpected artifact ${String(unexpected[0])}`);
    }
    if (missing.length > 0) {
        throw new Error(`${label} is missing manifest artifact ${String(missing[0])}`);
    }
}

function readWasmManifest(root: string): WasmManifest {
    return parseJsonWithUniqueKeys<WasmManifest>(
        readFileSync(resolve(root, WASM_MANIFEST_PATH), 'utf8'),
        WASM_MANIFEST_PATH
    );
}

function isMirrorSourceOnly(path: string): boolean {
    return path === `${AUDIO_ENGINE_WASM_MIRROR_ROOT}/.gitignore` || AUDIO_ENGINE_WASM_MIRROR_TEST_SOURCES.has(path);
}

function assertManifestDistributionContract(manifest: WasmManifest): void {
    const expectedPackages = wasmArtifacts.packages.map(({ id }) => id).sort();
    const actualPackages = Object.keys(manifest.packages).sort();
    const unexpectedPackage = actualPackages.find((id) => !expectedPackages.includes(id));
    if (unexpectedPackage !== undefined) {
        throw new Error(`WASM manifest has unexpected package ${unexpectedPackage}`);
    }
    const missingPackage = expectedPackages.find((id) => !actualPackages.includes(id));
    if (missingPackage !== undefined) {
        throw new Error(`WASM manifest is missing package ${missingPackage}`);
    }

    for (const spec of wasmArtifacts.packages) {
        const entry = manifest.packages[spec.id];
        if (entry === undefined) {
            throw new Error(`WASM manifest is missing package ${spec.id}`);
        }
        if (entry.crate !== spec.crateDir) {
            throw new Error(`WASM manifest package ${spec.id} has unexpected crate path ${entry.crate}`);
        }

        const expectedArtifacts = [...spec.artifacts].sort();
        const actualArtifacts = Object.keys(entry.artifacts).sort();
        const unexpectedArtifact = actualArtifacts.find((path) => !expectedArtifacts.includes(path));
        if (unexpectedArtifact !== undefined) {
            throw new Error(`WASM manifest package ${spec.id} has unexpected artifact ${unexpectedArtifact}`);
        }
        const missingArtifact = expectedArtifacts.find((path) => !actualArtifacts.includes(path));
        if (missingArtifact !== undefined) {
            throw new Error(`WASM manifest package ${spec.id} is missing artifact ${missingArtifact}`);
        }
    }
}

export function distributedWasmArtifactCensus(root: string): DistributedWasmArtifactCensus {
    const manifest = readWasmManifest(root);
    assertManifestDistributionContract(manifest);

    const artifacts = Object.values(manifest.packages)
        .flatMap((entry) => Object.keys(entry.artifacts))
        .sort();
    const expectedPublic = artifacts.filter((path) => path.startsWith(`${PUBLIC_WASM_ROOT}/`));
    const expectedCompleteMirror = artifacts.filter((path) => path.startsWith(`${AUDIO_ENGINE_WASM_MIRROR_ROOT}/`));

    assertExactArtifactCensus(
        'distributed public WASM tree',
        filesRecursively(root, PUBLIC_WASM_ROOT),
        [...expectedPublic, WASM_MANIFEST_PATH].sort()
    );
    assertExactArtifactCensus(
        'distributed AudioEngine WASM mirror',
        filesRecursively(root, AUDIO_ENGINE_WASM_MIRROR_ROOT).filter((path) => !isMirrorSourceOnly(path)),
        expectedCompleteMirror
    );

    return {
        textArtifacts: artifacts.filter((path) => !path.endsWith('.wasm')),
        wasmArtifacts: artifacts.filter((path) => path.endsWith('.wasm')),
    };
}

export function wasmReleaseInventoryContract(root: string, manifest: WasmManifest): SurfaceContract {
    const packages = Object.entries(manifest.packages).sort(([left], [right]) => left.localeCompare(right));
    return {
        kind: 'generated-binary',
        paths: ['public/wasm/**'],
        sources: packages.map(([, entry]) => `${entry.crate}/`),
        revisions: [
            `rust ${manifest.toolchain.rustToolchain}`,
            `wasm-pack ${manifest.toolchain.wasmPack}`,
            `wasm-bindgen ${manifest.toolchain.wasmBindgen}`,
            `wasm-opt ${manifest.toolchain.wasmOpt}`,
        ],
        digests: [`sha256:${fileSha256(resolve(root, 'public/wasm/manifest.json'))}:public/wasm/manifest.json`],
        licenses: ['Apache-2.0', `per-package terms:${DEPENDENCY_LICENSE_REPORT_PATH}`],
    };
}
