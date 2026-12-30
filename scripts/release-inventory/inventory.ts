import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

import { checkElectronRuntimeProvenance, electronReleaseInventoryContract } from '../checkElectronRuntimeProvenance.ts';
import { checkLevainProvenance } from '../checkLevainProvenance.ts';
import { checkLgplRuntimeProvenance } from '../checkLgplRuntimeProvenance.ts';
import { checkProjectLicense } from '../checkProjectLicense.ts';
import { parseJsonWithUniqueKeys } from '../strictJson.ts';
import { wasmArtifacts } from '../wasm-artifacts.ts';
import { assessWholeEngineQuantumCapability } from '../wholeEngineQuantumCapability.ts';

import {
    REQUIRED_COMPONENT_PATHS,
    REQUIRED_MARKS,
    type ProjectLicensePreflight,
    type ReleaseInventory,
    type ReleaseInventoryCheckReceipt,
    type ReleaseSurface,
} from './contracts.ts';
import { assertDdspModelsReleaseInventory, assertDdspTfjsRuntimeReleaseInventory } from './ddsp.ts';
import {
    adaptedMitSourceReleaseInventoryContract,
    audioWorkletReleaseInventoryContract,
    assertProjectLicenseDistributionReleaseInventory,
    trademarkReleaseInventoryContract,
} from './distribution-contracts.ts';
import { assertGrandBouleMeasurementAdmission } from './grand-boule-measurement.ts';
import {
    assertGrandBouleDesignAroundSource,
    assertGrandBouleReleasedInWasm,
    assertGrandBouleRustWasmBoundary,
} from './grand-boule.ts';
import { ownerVisualAssetReleaseInventoryContract } from './owner-visual-assets.ts';
import { readReleaseInventoryContents } from './repository-read.ts';
import { loadRepositorySnapshot } from './repository-snapshot.ts';
import { assertGrandBouleReleaseInventory, assertSurfaceContract, validateReleaseInventory } from './surfaces.ts';
import { wasmReleaseInventoryContract } from './wasm.ts';

export function validateDdspReleaseInventorySurfaces(
    root: string,
    inventory: ReleaseInventory,
    validateSurface: (surfaceId: string, validate: () => void) => void
): void {
    const ddspTfjsRuntimeSurface = inventory.surfaces.find((surface) => surface.id === 'ddsp-tfjs-runtime');
    validateSurface('ddsp-tfjs-runtime', () => assertDdspTfjsRuntimeReleaseInventory(root, ddspTfjsRuntimeSurface));
    const ddspModelsSurface = inventory.surfaces.find((surface) => surface.id === 'ddsp-models');
    validateSurface('ddsp-models', () => assertDdspModelsReleaseInventory(root, ddspModelsSurface));
}

function assertElectronReleaseInventory(inventory: ReleaseInventory): void {
    const electronSurface = inventory.surfaces.find((surface) => surface.id === 'desktop-shell');
    for (const [field, expected] of Object.entries(electronReleaseInventoryContract())) {
        if (JSON.stringify(electronSurface?.[field as keyof ReleaseSurface]) !== JSON.stringify(expected)) {
            throw new Error(`Electron release inventory ${field} does not match provenance`);
        }
    }
}

function assertLevainReleaseInventory(
    inventory: ReleaseInventory,
    levain: ReturnType<typeof checkLevainProvenance>
): void {
    const levainSurface = inventory.surfaces.find((surface) => surface.id === 'levain-sample-bank');
    const levainContract = {
        sources: [levain.source.repository],
        revisions: [levain.source.revision],
        digests: [`git-tree:${levain.source.tree}`, 'file-level:public/samples/levain/provenance.tsv'],
        licenses: [levain.source.license, 'Apache-2.0'],
    };
    for (const [field, expected] of Object.entries(levainContract)) {
        if (JSON.stringify(levainSurface?.[field as keyof ReleaseSurface]) !== JSON.stringify(expected)) {
            throw new Error(`Levain release inventory ${field} does not match provenance`);
        }
    }
}

export function checkReleaseInventory(
    root: string,
    projectLicensePreflight: ProjectLicensePreflight = (preflightRoot, inventoryContents) =>
        checkProjectLicense(preflightRoot, undefined, inventoryContents),
    inventory?: ReleaseInventory
): ReleaseInventoryCheckReceipt {
    const inventoryPath = resolve(root, 'release/open-source-inventory.json');
    const inventoryContents = inventory === undefined ? readReleaseInventoryContents(root) : JSON.stringify(inventory);
    const currentInventory = inventory ?? parseJsonWithUniqueKeys<ReleaseInventory>(inventoryContents, inventoryPath);
    projectLicensePreflight(root, inventoryContents);
    const snapshot = loadRepositorySnapshot(root, currentInventory);
    const errors = validateReleaseInventory(currentInventory, snapshot, REQUIRED_MARKS, REQUIRED_COMPONENT_PATHS);
    if (errors.length > 0) {
        throw new Error(errors.join('\n\n'));
    }
    const validatedSurfaceIds: string[] = [];
    const validateSurface = (surfaceId: string, validate: () => void): void => {
        validate();
        validatedSurfaceIds.push(surfaceId);
    };
    execFileSync(process.execPath, [resolve(root, 'scripts/verify-wasm-artifacts.ts')], {
        cwd: root,
        stdio: 'inherit',
    });
    assertGrandBouleRustWasmBoundary(root);
    assertGrandBouleDesignAroundSource(root);
    assertGrandBouleReleasedInWasm(root);
    assertGrandBouleMeasurementAdmission(root);
    const wholeEngineCapability = assessWholeEngineQuantumCapability(root);
    const wasmSurface = currentInventory.surfaces.find((surface) => surface.id === 'project-wasm');
    validateSurface('project-wasm', () =>
        assertSurfaceContract(wasmSurface, wasmReleaseInventoryContract(root, wasmArtifacts.readManifest()), 'WASM')
    );
    const projectLicenseSurface = currentInventory.surfaces.find(
        (surface) => surface.id === 'project-license-distribution'
    );
    validateSurface('project-license-distribution', () =>
        assertProjectLicenseDistributionReleaseInventory(root, projectLicenseSurface)
    );
    const grandBouleSurface = currentInventory.surfaces.find((surface) => surface.id === 'grand-boule');
    validateSurface('grand-boule', () => assertGrandBouleReleaseInventory(root, grandBouleSurface));
    const workletSurface = currentInventory.surfaces.find((surface) => surface.id === 'audio-worklet-sources');
    validateSurface('audio-worklet-sources', () =>
        assertSurfaceContract(workletSurface, audioWorkletReleaseInventoryContract(root), 'audio worklet')
    );
    const adaptedMitSurface = currentInventory.surfaces.find((surface) => surface.id === 'mi-plaits-dsp-rs-adaptation');
    validateSurface('mi-plaits-dsp-rs-adaptation', () =>
        assertSurfaceContract(
            adaptedMitSurface,
            adaptedMitSourceReleaseInventoryContract(root),
            'mi-plaits-dsp-rs adaptation'
        )
    );
    const trademarkSurface = currentInventory.surfaces.find((surface) => surface.id === 'third-party-marks');
    validateSurface('third-party-marks', () =>
        assertSurfaceContract(trademarkSurface, trademarkReleaseInventoryContract(root), 'trademark')
    );
    const ownerVisualAssetSurface = currentInventory.surfaces.find((surface) => surface.id === 'owner-visual-assets');
    validateSurface('owner-visual-assets', () =>
        assertSurfaceContract(
            ownerVisualAssetSurface,
            ownerVisualAssetReleaseInventoryContract(root),
            'owner visual asset'
        )
    );
    validateDdspReleaseInventorySurfaces(root, currentInventory, validateSurface);
    checkElectronRuntimeProvenance(root);
    assertElectronReleaseInventory(currentInventory);
    validatedSurfaceIds.push('desktop-shell');
    checkLgplRuntimeProvenance(root);
    const levain = checkLevainProvenance(root);
    assertLevainReleaseInventory(currentInventory, levain);
    validatedSurfaceIds.push('levain-sample-bank');
    process.stdout.write(
        `release inventory valid: ${String(currentInventory.surfaces.length)} surfaces, ${String(snapshot.releaseFiles.length)} files, ${String(snapshot.externalReferences.length)} external references, ${String(levain.samples.length)} Levain samples, ${String(levain.generatedFiles.length)} generated Levain files\n`
    );
    if (wholeEngineCapability.status === 'unestablished') {
        process.stdout.write(
            `whole-engine capability unestablished: ${wholeEngineCapability.worker} spread ${wholeEngineCapability.spreadPct}% exceeds ${wholeEngineCapability.thresholdPct}%\n`
        );
    } else {
        process.stdout.write('whole-engine reference project capability established\n');
    }
    return { validatedSurfaceIds, wholeEngineCapability };
}
