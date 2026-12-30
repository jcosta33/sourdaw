import { type ReleaseSurface, type RepositorySnapshotFileReader } from './contracts.ts';
import {
    assertCanonicalGrandBouleProviderPolicySymlinks,
    repositoryReadBudget,
    repositorySnapshotFileReader,
    trackedSetSha256,
} from './repository-read.ts';

type GrandBouleReleaseBoundary = {
    paths: readonly string[];
    excludedPaths?: readonly string[];
    gitPathspecs: readonly string[];
    digestLabel: string;
    /**
     * Content-pins the boundary's bytes as `tracked-set-sha256:<hex>:<label>`. Only the admitted
     * Grand Boule DSP source and its admission record set it. Every other boundary records
     * `tracked-set:<label>` and is checked only for tracked, readable files, so edits to shared app
     * files never move the inventory.
     */
    pinsAdmittedBytes?: true;
};

export const GRAND_BOULE_PROVIDER_POLICY_SYMLINK_PATHS = [
    'src/modules/GrandBoule/CLAUDE.md',
    'src/modules/GrandBoule/CODEX.md',
    'src/modules/GrandBoule/GEMINI.md',
    'src/modules/GrandBoule/KIMI.md',
    'src/modules/GrandBoule/ZCODE.md',
] as const;

const GRAND_BOULE_LIVE_RUNTIME_SHARED_PATHS = [
    'src/modules/AudioEngine/engine/GrandBouleNode.ts',
    'src/modules/AudioEngine/engine/wasmDeviceRegistry.ts',
    'src/modules/AudioEngine/models/AudioEngineState.ts',
    'src/modules/AudioEngine/models/GrandBouleRingProtocol.ts',
    'src/modules/AudioEngine/repositories/createWebAudioEngine.ts',
    'src/modules/Transport/useCases/scheduling/createMidiNoteExpressionWindow.ts',
    'src/modules/Transport/useCases/scheduling/createMidiStoredControllerWindow.ts',
    'src/modules/Transport/useCases/scheduling/createMidiWindowClock.ts',
    'src/modules/Transport/useCases/scheduling/createMidiWindowNoteSelection.ts',
    'src/modules/Transport/useCases/scheduling/emitMidiWindowEvent.ts',
    'src/modules/Transport/useCases/scheduling/midiWindowTrackPlanTypes.ts',
    'src/modules/Transport/useCases/scheduling/planMidiWindowTrackEvents.ts',
    'src/modules/Transport/useCases/scheduling/resolveMidiTrackPlayback.ts',
    'src/modules/Transport/useCases/scheduling/scheduleMidiNotes.ts',
    'src/modules/Transport/useCases/scheduling/scheduleMidiTrackWindow.ts',
    'src/modules/AudioEngine/models/AudioEngineStateOwners/AudioDeviceNode.ts',
    'src/modules/AudioEngine/models/AudioEngineStateOwners/AudioEngineStatus.ts',
    'src/modules/AudioEngine/models/AudioEngineStateOwners/AudioGraphStrip.ts',
] as const;

export const GRAND_BOULE_RELEASE_REGISTRY = {
    kind: 'project-source',
    retention: 'keep',
    owner: 'OS-10',
    releaseModes: ['source', 'web', 'desktop'],
    productSurfaces: ['Grand Boule source, browser WASM, and desktop runtime'],
    boundaries: [
        {
            paths: ['crates/daw-dsp/src/grand_boule/**'],
            gitPathspecs: ['crates/daw-dsp/src/grand_boule'],
            digestLabel: 'grand-boule-native-rust',
            pinsAdmittedBytes: true,
        },
        {
            paths: ['.agents/decisions/0036-readmit-grand-boule.md'],
            gitPathspecs: ['.agents/decisions/0036-readmit-grand-boule.md'],
            digestLabel: 'grand-boule-admission-decision',
            pinsAdmittedBytes: true,
        },
        {
            paths: [
                'src/modules/Arrangement/models/PluginDescriptors/GrandBouleDescriptor.ts',
                'src/modules/Arrangement/models/PluginDescriptors/GrandBouleDescriptorGuidance.ts',
                'src/modules/Arrangement/useCases/preset/sidebarInstrumentPresets.ts',
                'src/modules/ContentBrowser/presentations/views/Sidebar/InstrumentsTab.tsx',
                'src/modules/ContentBrowser/presentations/views/Sidebar/instrumentsTab/catalog.ts',
                'src/modules/ContentBrowser/presentations/views/Sidebar/instrumentsTab/premiumInstrumentCards.tsx',
                'src/modules/ContentBrowser/presentations/views/Sidebar/instrumentsTab/useInstrumentPresetActions.ts',
                'src/modules/ContentBrowser/presentations/views/Sidebar/instrumentsTab/SavePresetForm.tsx',
                'src/modules/ContentBrowser/presentations/views/Sidebar/instrumentsTab/InstrumentsTabViews.tsx',
            ],
            gitPathspecs: [
                'src/modules/Arrangement/models/PluginDescriptors/GrandBouleDescriptor.ts',
                'src/modules/Arrangement/models/PluginDescriptors/GrandBouleDescriptorGuidance.ts',
                'src/modules/Arrangement/useCases/preset/sidebarInstrumentPresets.ts',
                'src/modules/ContentBrowser/presentations/views/Sidebar/InstrumentsTab.tsx',
                'src/modules/ContentBrowser/presentations/views/Sidebar/instrumentsTab/catalog.ts',
                'src/modules/ContentBrowser/presentations/views/Sidebar/instrumentsTab/premiumInstrumentCards.tsx',
                'src/modules/ContentBrowser/presentations/views/Sidebar/instrumentsTab/useInstrumentPresetActions.ts',
                'src/modules/ContentBrowser/presentations/views/Sidebar/instrumentsTab/SavePresetForm.tsx',
                'src/modules/ContentBrowser/presentations/views/Sidebar/instrumentsTab/InstrumentsTabViews.tsx',
            ],
            digestLabel: 'grand-boule-discovery-catalog',
        },
        {
            paths: [
                'src/infra/release/deviceReleaseAdmission.ts',
                'src/modules/AudioEngine/repositories/deviceStrategy/nativeDspDeviceFactories.ts',
                'src/modules/AudioEngine/repositories/deviceStrategy/unrenderableCatalogDeviceTypes.ts',
                'src/utils/nativeDspDeviceTypes.ts',
            ],
            gitPathspecs: [
                'src/infra/release/deviceReleaseAdmission.ts',
                'src/modules/AudioEngine/repositories/deviceStrategy/nativeDspDeviceFactories.ts',
                'src/modules/AudioEngine/repositories/deviceStrategy/unrenderableCatalogDeviceTypes.ts',
                'src/utils/nativeDspDeviceTypes.ts',
            ],
            digestLabel: 'grand-boule-factory-admission',
        },
        {
            paths: [
                ...GRAND_BOULE_LIVE_RUNTIME_SHARED_PATHS.slice(0, 5),
                'src/modules/AudioEngine/repositories/webAudioEngine/**',
                'src/modules/AudioEngine/workers/grandBouleEngineWorker.ts',
                'src/modules/AudioEngine/worklets/grandBoule*.ts',
                ...GRAND_BOULE_LIVE_RUNTIME_SHARED_PATHS.slice(5),
            ],
            gitPathspecs: [
                ...GRAND_BOULE_LIVE_RUNTIME_SHARED_PATHS.slice(0, 5),
                // The engine's concern units hash with the composer; their specs reach no artifact.
                'src/modules/AudioEngine/repositories/webAudioEngine',
                ':(exclude,glob)src/modules/AudioEngine/repositories/webAudioEngine/**/__tests__/**',
                'src/modules/AudioEngine/workers/grandBouleEngineWorker.ts',
                ':(glob)src/modules/AudioEngine/worklets/grandBoule*.ts',
                ...GRAND_BOULE_LIVE_RUNTIME_SHARED_PATHS.slice(5),
            ],
            digestLabel: 'grand-boule-live-runtime',
        },
        // `paths` states surface membership for licensing; `gitPathspecs` states what
        // a released Grand Boule project is read back through, so it hashes only what
        // this surface distributes. The shared files outside the module stay pinned
        // whole because they are the registration and argument-versioning contracts
        // that decide how a stored Grand Boule command is resolved and dispatched: a
        // change to any of them can change what an already-released project does, and
        // no per-declaration hashing exists to narrow them. Tests and module guidance
        // are excluded because nothing in them reaches a distributed artifact.
        {
            paths: [
                'src/modules/GrandBoule/**',
                'src/modules/Command/useCases/versionedCommandArgumentKeys.ts',
                'src/modules/Arrangement/useCases/index.ts',
                'src/modules/Arrangement/useCases/device/setDeviceState.ts',
                'src/app/composeGrandBoule.ts',
                'src/app/getProductionCommandHandlerMaps.ts',
                'src/utils/handlerContract.ts',
            ],
            excludedPaths: GRAND_BOULE_PROVIDER_POLICY_SYMLINK_PATHS,
            gitPathspecs: [
                'src/modules/GrandBoule',
                ...GRAND_BOULE_PROVIDER_POLICY_SYMLINK_PATHS.map((path) => `:(exclude)${path}`),
                ':(exclude,glob)src/modules/GrandBoule/**/__tests__/**',
                ':(exclude)src/modules/GrandBoule/AGENTS.md',
                'src/modules/Command/useCases/versionedCommandArgumentKeys.ts',
                'src/modules/Arrangement/useCases/index.ts',
                'src/modules/Arrangement/useCases/device/setDeviceState.ts',
                'src/app/composeGrandBoule.ts',
                'src/app/getProductionCommandHandlerMaps.ts',
                'src/utils/handlerContract.ts',
            ],
            digestLabel: 'grand-boule-project-state',
        },
        {
            paths: [
                'src/app/prepareOfflineDeviceSetup.ts',
                'src/modules/AudioEngine/useCases/buildDeviceChain.ts',
                'src/modules/GrandBoule/useCases/prepareOfflineGrandBoule.ts',
            ],
            gitPathspecs: [
                'src/app/prepareOfflineDeviceSetup.ts',
                'src/modules/AudioEngine/useCases/buildDeviceChain.ts',
                'src/modules/GrandBoule/useCases/prepareOfflineGrandBoule.ts',
            ],
            digestLabel: 'grand-boule-offline-composition',
        },
        {
            paths: [
                'crates/daw-dsp/benches/quantum.rs',
                'crates/daw-dsp/benches/wasm/deviceRecipes.js',
                'crates/daw-dsp/benches/wasm/quantumCostProcessor.js',
                'crates/daw-dsp/benches/wasm/run.mjs',
                'scripts/quantumMeasurementCalibration.ts',
                'crates/daw-dsp/benches/wasm/measurementCensus.mjs',
                'crates/daw-dsp/benches/wasm/measurementCensus.d.mts',
                'crates/daw-dsp/benches/wasm/renderTable.mjs',
                'crates/daw-dsp/benches/wasm/renderTable.d.mts',
                'crates/daw-dsp/benches/quantum-cost-table.json',
                'crates/daw-dsp/benches/quantum-cost-table.md',
                'crates/daw-dsp/tests/quantum_bench_census.rs',
                'scripts/checkReleaseInventory.ts',
                'scripts/release-inventory/contracts.ts',
                'scripts/release-inventory/ddsp.ts',
                'scripts/release-inventory/distribution-contracts.ts',
                'scripts/release-inventory/grand-boule-measurement.ts',
                'scripts/release-inventory/grand-boule-release.ts',
                'scripts/release-inventory/grand-boule.ts',
                'scripts/release-inventory/inventory.ts',
                'scripts/release-inventory/owner-icon-decoding.ts',
                'scripts/release-inventory/owner-visual-assets.ts',
                'scripts/release-inventory/repository-read.ts',
                'scripts/release-inventory/repository-snapshot.ts',
                'scripts/release-inventory/source-analysis.ts',
                'scripts/release-inventory/surfaces.ts',
                'scripts/release-inventory/wasm.ts',
            ],
            gitPathspecs: [
                'crates/daw-dsp/benches/quantum.rs',
                'crates/daw-dsp/benches/wasm/deviceRecipes.js',
                'crates/daw-dsp/benches/wasm/quantumCostProcessor.js',
                'crates/daw-dsp/benches/wasm/run.mjs',
                'scripts/quantumMeasurementCalibration.ts',
                'crates/daw-dsp/benches/wasm/measurementCensus.mjs',
                'crates/daw-dsp/benches/wasm/measurementCensus.d.mts',
                'crates/daw-dsp/benches/wasm/renderTable.mjs',
                'crates/daw-dsp/benches/wasm/renderTable.d.mts',
                'crates/daw-dsp/benches/quantum-cost-table.json',
                'crates/daw-dsp/benches/quantum-cost-table.md',
                'crates/daw-dsp/tests/quantum_bench_census.rs',
                'scripts/checkReleaseInventory.ts',
                'scripts/release-inventory/contracts.ts',
                'scripts/release-inventory/ddsp.ts',
                'scripts/release-inventory/distribution-contracts.ts',
                'scripts/release-inventory/grand-boule-measurement.ts',
                'scripts/release-inventory/grand-boule-release.ts',
                'scripts/release-inventory/grand-boule.ts',
                'scripts/release-inventory/inventory.ts',
                'scripts/release-inventory/owner-icon-decoding.ts',
                'scripts/release-inventory/owner-visual-assets.ts',
                'scripts/release-inventory/repository-read.ts',
                'scripts/release-inventory/repository-snapshot.ts',
                'scripts/release-inventory/source-analysis.ts',
                'scripts/release-inventory/surfaces.ts',
                'scripts/release-inventory/wasm.ts',
            ],
            digestLabel: 'grand-boule-release-proof',
        },
    ] satisfies readonly GrandBouleReleaseBoundary[],
} as const;

export function grandBouleReleaseInventoryContract(
    root: string,
    readFile: RepositorySnapshotFileReader = repositorySnapshotFileReader
): Pick<
    ReleaseSurface,
    | 'kind'
    | 'retention'
    | 'owner'
    | 'releaseModes'
    | 'paths'
    | 'sources'
    | 'revisions'
    | 'digests'
    | 'licenses'
    | 'productSurfaces'
> {
    for (const { excludedPaths } of GRAND_BOULE_RELEASE_REGISTRY.boundaries) {
        if (excludedPaths !== undefined) {
            assertCanonicalGrandBouleProviderPolicySymlinks(root, excludedPaths);
        }
    }

    const budget = repositoryReadBudget(readFile);
    return {
        kind: GRAND_BOULE_RELEASE_REGISTRY.kind,
        retention: GRAND_BOULE_RELEASE_REGISTRY.retention,
        owner: GRAND_BOULE_RELEASE_REGISTRY.owner,
        releaseModes: [...GRAND_BOULE_RELEASE_REGISTRY.releaseModes],
        paths: GRAND_BOULE_RELEASE_REGISTRY.boundaries.flatMap(({ paths }) => [...paths]),
        sources: [
            'crates/daw-dsp/src/grand_boule/',
            '.agents/decisions/0036-readmit-grand-boule.md',
            'Grand Boule discovery, catalog, factory, and release-admission source',
            'Grand Boule AudioEngine live host, registry, scheduling, worker, and worklet source',
            'Grand Boule project-state action, hydration, and offline-composition source',
            'Grand Boule browser runner, gates, reference population, processor, recipe, renderer, native benchmark, census, retained JSON/Markdown evidence, and release-checker source',
            'distributed daw-dsp WASM glue, declarations, mirrors, and binary',
        ],
        revisions: [
            'current tracked Rust source',
            'current tracked ADR 0036 source-admission record',
            'current tracked discovery, factory, and release-admission boundaries',
            'current tracked live host, scheduling, action, hydration, and offline boundaries',
            'current tracked browser/native measurement proof sources, retained evidence, and exact source-digest list owners',
        ],
        digests: GRAND_BOULE_RELEASE_REGISTRY.boundaries.map(({ gitPathspecs, digestLabel, pinsAdmittedBytes }) => {
            // Hashing is also the readability check: it refuses an empty, missing, or unsafe tracked set.
            const digest = trackedSetSha256(root, gitPathspecs, readFile, budget);
            return pinsAdmittedBytes === true
                ? `tracked-set-sha256:${digest}:${digestLabel}`
                : `tracked-set:${digestLabel}`;
        }),
        licenses: ['Apache-2.0'],
        productSurfaces: [...GRAND_BOULE_RELEASE_REGISTRY.productSurfaces],
    };
}
