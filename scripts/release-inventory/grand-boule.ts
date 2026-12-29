import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { wasmArtifacts } from '../wasm-artifacts.ts';
import { assessWholeEngineQuantumCapability } from '../wholeEngineQuantumCapability.ts';

import { trackedFiles } from './repository-read.ts';
import { declaredBody, hasGrandBouleConstructorText } from './source-analysis.ts';
import { distributedWasmArtifactCensus } from './wasm.ts';

export function assertGrandBouleRustWasmBoundary(root: string): void {
    const source = readFileSync(resolve(root, 'crates/daw-dsp/src/lib.rs'), 'utf8');
    const declarations = source.match(/pub\s+mod\s+grand_boule\s*;/gu) ?? [];
    const gatedModule =
        /#\[cfg\s*\(\s*not\s*\(\s*target_arch\s*=\s*"wasm32"\s*\)\s*\)\s*\]\s*pub\s+mod\s+grand_boule\s*;/u;
    if (declarations.length !== 1 || gatedModule.test(source)) {
        throw new Error('Grand Boule must be included in the wasm32 crate graph at crates/daw-dsp/src/lib.rs');
    }
}

export const GRAND_BOULE_RUST_SOURCE_ADMISSION = {
    'coupled_strings.rs':
        'owner-admitted aftersound implementation retaining Weinreich inputs BRIDGE_COUPLING_GAIN=30 and HORIZONTAL_MIX=0.7',
    'duplex.rs': 'owner-admitted implementation using standard duplex-string acoustics',
    'engine.rs': 'owner-admitted orchestration and product voicing',
    'hammer.rs': 'owner-admitted implementation of the cited Stulov scientific relation',
    'longitudinal.rs': 'owner-admitted implementation using standard longitudinal-mode physics',
    'mechanical_noise.rs': 'owner-admitted implementation informed by cited mechanical-transient observations',
    'midi2.rs': 'owner-admitted implementation of public MIDI protocol facts',
    'mod.rs': 'owner-admitted host and WASM boundary',
    'parameters.rs': 'owner-admitted curves retaining cited Russell and Rossing measurement anchors',
    'pedals.rs': 'owner-admitted implementation using standard piano mechanics',
    'radiation.rs': 'owner-admitted radiation and microphone model',
    'soundboard.rs': 'owner-admitted finite body kernels and processing',
    'string.rs': 'owner-admitted modal coefficient implementation from standard string equations',
    'sympathetic.rs': 'owner-admitted sympathetic-resonance implementation',
    'voice.rs': 'owner-admitted voice lifecycle and coefficient composition',
} as const;

export function assertGrandBouleRustSourceAdmission(root: string): void {
    const rustRoot = 'crates/daw-dsp/src/grand_boule';
    const actual = trackedFiles(root, [rustRoot]).map((path) => path.slice(`${rustRoot}/`.length));
    const expected = Object.keys(GRAND_BOULE_RUST_SOURCE_ADMISSION).sort();
    const unsupported = actual.find((path) => !expected.includes(path));
    const missing = expected.find((path) => !actual.includes(path));
    if (unsupported !== undefined) {
        throw new Error(`Grand Boule Rust source has unsupported attribution gap: ${unsupported}`);
    }
    if (missing !== undefined) {
        throw new Error(`Grand Boule Rust source admission boundary is missing: ${missing}`);
    }
}

function rustGrandBouleConstructorTuple(source: string): number[] | null {
    const implBody = declaredBody(source, /\bimpl\s+GrandBouleEngine\s*\{/u);
    if (implBody === undefined) {
        return null;
    }
    const constructorBody = declaredBody(
        implBody,
        /\bpub\s+fn\s+new\s*\(\s*sample_rate\s*:\s*f32\s*,\s*voice_count\s*:\s*usize\s*\)\s*->\s*Self\s*\{/u
    );
    if (constructorBody === undefined || /\breturn\b/u.test(constructorBody)) {
        return null;
    }
    const initializer = declaredBody(constructorBody, /\bSelf\s*\{/u);
    if (initializer === undefined) {
        return null;
    }
    return [
        'hammer_hardness_scale',
        'hammer_mass_scale',
        'soundboard_brightness',
        'sympathetic_level',
        'body_resonance',
        'tone_color',
    ].map((field) => {
        const value = initializer.match(new RegExp(String.raw`\b${field}\s*:\s*(-?\d+(?:\.\d+)?)`, 'u'))?.[1];
        return value === undefined ? Number.NaN : Number(value);
    });
}

export function assertGrandBouleDesignAroundSource(root: string): void {
    assertGrandBouleRustSourceAdmission(root);
    assertGrandBouleSoundboardSource(root);
    assertGrandBouleParameterSource(root);
    assertGrandBouleConstructorSource(root);
    assertGrandBouleCoupledStringsSource(root);
    assertGrandBouleProductVoicings(root);
}

function assertGrandBouleSoundboardSource(root: string): void {
    const soundboardPath = 'crates/daw-dsp/src/grand_boule/soundboard.rs';
    const soundboard = readFileSync(resolve(root, soundboardPath), 'utf8');
    for (const required of [
        'const FIR_STAGE_COUNT: usize = 12;',
        'struct FeedForwardDelay',
        'const WARM_LEFT: KernelSpec',
        'const WARM_RIGHT: KernelSpec',
        'const OPEN_LEFT: KernelSpec',
        'const OPEN_RIGHT: KernelSpec',
        'input + delayed * self.delayed_gain',
    ]) {
        if (!soundboard.includes(required)) {
            throw new Error(`Grand Boule FIR body contract is missing ${required} in ${soundboardPath}`);
        }
    }
    for (const forbidden of ['SOUNDBOARD_MODES', 'rebuild_modes', 'gain_left:', 'gain_right:', 'y1:', 'y2:']) {
        if (soundboard.includes(forbidden)) {
            throw new Error(
                `Grand Boule FIR body contract rejects modal body source ${forbidden} in ${soundboardPath}`
            );
        }
    }
}

function assertGrandBouleParameterSource(root: string): void {
    const parametersPath = 'crates/daw-dsp/src/grand_boule/parameters.rs';
    const parameters = readFileSync(resolve(root, parametersPath), 'utf8');
    if (!parameters.includes('Project tuning curves and standard piano mappings')) {
        throw new Error(`Grand Boule parameter provenance must label project tuning in ${parametersPath}`);
    }
    if (/(?:Jaatinen|Pätynen|Hinrichsen|Steinway D|HAL RT|patent)/iu.test(parameters)) {
        throw new Error(`Grand Boule parameter provenance contains an unsupported source claim in ${parametersPath}`);
    }
    if (!parameters.includes('let exponent = 7.86_f32 + 1.88 * t.powf(1.32) + 0.14 * t * (1.0 - t);')) {
        throw new Error(`Grand Boule project hammer-stiffness curve is missing in ${parametersPath}`);
    }
    if (/8\.0_f32\s*\+\s*0\.020\s*\*\s*\(key as f32 - 1\.0\)/u.test(parameters)) {
        throw new Error(`Grand Boule rejects the legacy hammer-stiffness formula in ${parametersPath}`);
    }
}

function assertGrandBouleConstructorSource(root: string): void {
    const enginePath = 'crates/daw-dsp/src/grand_boule/engine.rs';
    const engine = readFileSync(resolve(root, enginePath), 'utf8');
    const constructorTuple = rustGrandBouleConstructorTuple(engine);
    const balancedTuple = [0.92, 1.08, 0.48, 0.58, 0.52, -0.08];
    if (JSON.stringify(constructorTuple) !== JSON.stringify(balancedTuple)) {
        throw new Error(`Grand Boule Rust constructor must use the balanced-grand tuple in ${enginePath}`);
    }
}

function assertGrandBouleCoupledStringsSource(root: string): void {
    const coupledStringsPath = 'crates/daw-dsp/src/grand_boule/coupled_strings.rs';
    const coupledStrings = readFileSync(resolve(root, coupledStringsPath), 'utf8');
    for (const required of [
        'fn polarization_decay_hz(note_frequency_hz: f32) -> PolarizationDecay',
        'prompt_hz: 0.58 + 0.72 * register + 7.2 * register.powf(2.4)',
        'aftersound_hz: 0.012 + 0.025 * register + 0.105 * register * register',
        'const POLARIZATION_TRANSFER_GAIN: f32 = 30.0;',
        'const AFTERSOUND_MIX: f32 = 0.7;',
        'No body or soundboard property enters string coefficient',
    ]) {
        if (!coupledStrings.includes(required)) {
            throw new Error(
                `Grand Boule project polarization-decay source is missing ${required} in ${coupledStringsPath}`
            );
        }
    }
    if (
        /(?:sigma_bridge|bridge[- ]admittance|SIGMA_SLOW_SCALE|BRIDGE_COUPLING_GAIN|0\.8\s*\+\s*fundamental_hz\s*\*\s*0\.004)/iu.test(
            coupledStrings
        )
    ) {
        throw new Error(`Grand Boule rejects the legacy bridge-derived decay source in ${coupledStringsPath}`);
    }
}

function assertGrandBouleProductVoicings(root: string): void {
    const voicingsPath = 'src/modules/GrandBoule/models/GrandBouleMorphState.ts';
    const voicings = readFileSync(resolve(root, voicingsPath), 'utf8');
    const productVoicings = {
        'balanced-grand': [0.92, 1.08, 0.48, 0.58, 0.52, -0.08],
        'mellow-grand': [0.72, 1.25, 0.32, 0.74, 0.82, -0.58],
        'clear-grand': [1.34, 0.82, 0.78, 0.36, 0.42, 0.56],
        'singing-grand': [1.12, 0.94, 0.68, 0.66, 0.57, 0.28],
    } as const;
    const legacyVoicingTuples = [
        [1, 1, 0.55, 0.5, 0.6, 0],
        [0.6, 1.4, 0.25, 0.8, 0.9, -0.7],
        [1.5, 0.7, 0.85, 0.3, 0.35, 0.7],
        [1.2, 0.85, 0.75, 0.6, 0.5, 0.4],
    ] as const;
    const tupleFields = [
        'hammerHardnessScale',
        'hammerMassScale',
        'soundboardBrightness',
        'sympatheticLevel',
        'bodyResonance',
        'toneColor',
    ] as const;
    for (const [id, expectedTuple] of Object.entries(productVoicings)) {
        const block = voicings.match(new RegExp(String.raw`\{\s*id:\s*['"]${id}['"][\s\S]*?\n\s*\}`, 'u'))?.[0];
        if (block === undefined) {
            throw new Error(`Grand Boule product voicing contract is missing neutral id ${id} in ${voicingsPath}`);
        }
        const tuple = tupleFields.map((field) => {
            const value = block.match(new RegExp(String.raw`${field}:\s*(-?\d+(?:\.\d+)?)`, 'u'))?.[1];
            return value === undefined ? Number.NaN : Number(value);
        });
        if (legacyVoicingTuples.some((legacyTuple) => JSON.stringify(tuple) === JSON.stringify(legacyTuple))) {
            throw new Error(
                `Grand Boule product voicing contract rejects a legacy branded tuple for ${id} in ${voicingsPath}`
            );
        }
        if (JSON.stringify(tuple) !== JSON.stringify(expectedTuple)) {
            throw new Error(
                `Grand Boule product voicing contract does not pin the project tuple for ${id} in ${voicingsPath}`
            );
        }
    }
    if (/name:\s*['"](?:Steinway|Bösendorfer|Bosendorfer|Yamaha|Fazioli)/u.test(voicings)) {
        throw new Error(
            `Grand Boule product voicing contract rejects brand-specific display labels in ${voicingsPath}`
        );
    }
    for (const legacyId of ['steinway-d', 'bosendorfer-imperial', 'yamaha-cfx', 'fazioli-f308']) {
        if (voicings.includes(legacyId)) {
            throw new Error(
                `Grand Boule product voicing contract rejects legacy branded id ${legacyId} in ${voicingsPath}`
            );
        }
    }
}

export function assertGrandBouleReleasedInWasm(root: string): void {
    const census = distributedWasmArtifactCensus(root);
    const dawDspPackage = wasmArtifacts.packages.find(({ id }) => id === 'daw-dsp');
    if (dawDspPackage === undefined) {
        throw new Error('distributed WASM contract is missing the daw-dsp package');
    }
    const dawDspArtifacts = new Set(dawDspPackage.artifacts);

    for (const path of census.textArtifacts.filter(
        (artifact) => dawDspArtifacts.has(artifact) && !artifact.endsWith('/package.json')
    )) {
        if (!hasGrandBouleConstructorText(path, readFileSync(resolve(root, path), 'utf8'))) {
            throw new Error(
                `Grand Boule constructor must be exposed exactly by distributed daw-dsp WASM surface ${path}`
            );
        }
    }

    for (const path of census.wasmArtifacts.filter((artifact) => dawDspArtifacts.has(artifact))) {
        const module = new WebAssembly.Module(readFileSync(resolve(root, path)));
        const constructorExport = WebAssembly.Module.exports(module).find(
            ({ name, kind }) => name === 'grandbouleinstance_new' && kind === 'function'
        );
        if (constructorExport === undefined) {
            throw new Error(
                `Grand Boule constructor export must be exposed by distributed daw-dsp WASM binary ${path}`
            );
        }
    }
}

/**
 * The measured reference project is an eleven-device audio-thread mix, so its
 * render budget is a whole-engine capability gate, never grand-boule-specific
 * (ADR 0038). Kept out of the Grand Boule admission so no surviving assertion
 * there claims provenance over bytes the narrowed census no longer pins.
 */
export function assertWholeEngineQuantumCapability(root: string): void {
    const result = assessWholeEngineQuantumCapability(root);
    if (result.status === 'unestablished') {
        throw new Error(
            `Whole-engine capability is unestablished: ${result.worker} spread ${result.spreadPct}% exceeds ${result.thresholdPct}%`
        );
    }
}
