#!/usr/bin/env node

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkReleaseInventory } from './release-inventory/inventory.ts';

export {
    ADAPTED_MIT_COMMIT,
    ADAPTED_MIT_LICENSE_PATH,
    ADAPTED_MIT_LICENSE_PROOF_PATH,
    ADAPTED_MIT_LICENSE_SHA256,
    ADAPTED_MIT_NOTICE_PATH,
    ADAPTED_MIT_SOURCE_PATH,
    ADAPTED_MIT_UPSTREAM_PROOF_PATH,
    ADAPTED_MIT_UPSTREAM_SOURCE_SHA256,
    ADAPTED_ORIGINAL_COMMIT,
    ADAPTED_ORIGINAL_MIT_LICENSE_PATH,
    ADAPTED_ORIGINAL_SOURCE_PATH,
    ADAPTED_ORIGINAL_SOURCE_SHA256,
    ADAPTED_ORIGINAL_UPSTREAM_PROOF_PATH,
    DDSP_ADMISSION_DECISION_PATH,
    DDSP_MODEL_PATHS,
    DDSP_TFJS_APPLICATION_RUNTIME_PATHS,
    DDSP_TFJS_RUNTIME_PATHS,
    DDSP_WITHHOLD_DECISION_PATH,
    OWNER_VISUAL_ASSET_PATHS,
    RELEASE_INVENTORY_READ_LIMITS,
    REQUIRED_COMPONENT_PATHS,
    REQUIRED_MARKS,
    REQUIRED_SNAPSHOT_PATHS,
    RETENTION_CLASSES,
    SNAPSHOT_DIGEST_SURFACES,
    TRADEMARK_NOTICE_PATH,
    type DistributedWasmArtifactCensus,
    type ReleaseInventory,
    type ReleaseInventoryCheckReceipt,
    type RepositorySnapshot,
    type RepositorySnapshotFileReader,
} from './release-inventory/contracts.ts';
export {
    fileSha256,
    pathAddressedSha256,
    readReleaseInventory,
} from './release-inventory/repository-read.ts';
export { loadRepositorySnapshot } from './release-inventory/repository-snapshot.ts';
export {
    distributedWasmArtifactCensus,
    wasmReleaseInventoryContract,
} from './release-inventory/wasm.ts';
export {
    GRAND_BOULE_RUST_SOURCE_ADMISSION,
    assertGrandBouleDesignAroundSource,
    assertGrandBouleReleasedInWasm,
    assertGrandBouleRustSourceAdmission,
    assertGrandBouleRustWasmBoundary,
    assertWholeEngineQuantumCapability,
} from './release-inventory/grand-boule.ts';
export { assertGrandBouleMeasurementAdmission } from './release-inventory/grand-boule-measurement.ts';
export {
    GRAND_BOULE_PROVIDER_POLICY_SYMLINK_PATHS,
    GRAND_BOULE_RELEASE_REGISTRY,
    grandBouleReleaseInventoryContract,
} from './release-inventory/grand-boule-release.ts';
export {
    assertOwnerVisualAssetIntegrity,
    ownerVisualAssetReleaseInventoryContract,
} from './release-inventory/owner-visual-assets.ts';
export {
    assertDdspModelsReleaseInventory,
    assertDdspTfjsRuntimeReleaseInventory,
    ddspModelsReleaseInventoryContract,
    ddspTfjsRuntimeReleaseInventoryContract,
} from './release-inventory/ddsp.ts';
export {
    adaptedMitSourceReleaseInventoryContract,
    assertAdaptedMitSourceProofs,
    assertProjectLicenseDistributionReleaseInventory,
    audioWorkletReleaseInventoryContract,
    projectLicenseDistributionReleaseInventoryContract,
    trademarkReleaseInventoryContract,
} from './release-inventory/distribution-contracts.ts';
export {
    assertGrandBouleReleaseInventory,
    validateReleaseInventory,
} from './release-inventory/surfaces.ts';
export {
    checkReleaseInventory,
    validateDdspReleaseInventorySurfaces,
} from './release-inventory/inventory.ts';

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === new URL(`file://${resolve(entry)}`).href) {
    checkReleaseInventory(resolve(fileURLToPath(new URL('..', import.meta.url))));
}
