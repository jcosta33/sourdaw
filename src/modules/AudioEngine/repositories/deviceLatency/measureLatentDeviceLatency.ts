import { fetchCompiledWasmModule } from '#/infra/audioWorklet/workletInitShared';
import {
    BACTERIA_LINEAR_CROSSOVER_REVISION_KEY,
    isCorrectedBacteriaLinearCrossoverRevision,
} from '#/utils/bacteriaParameterReplay';

import { applyBacteriaParam } from '../../models/BacteriaRuntimeControl';
import { applyCrustParam } from '../../models/CrustRuntimeControl';
import { applyGlutenParam } from '../../models/GlutenRuntimeControl';
import { applyGrinderParam } from '../../models/GrinderRuntimeControl';
import { type LatentBuiltinDeviceType } from '../../models/LatentBuiltinDevices';
import { applyKneadParam, applyProofChamberParam } from '../../models/OfflineParamReplay';
import { applyProofParam } from '../../models/ProofRuntimeControl';

// Type-only: the glue itself loads at call time below.
import type {
    BacteriaInstance,
    CrustInstance,
    GlutenInstance,
    GrinderInstance,
    KneadInstance,
    ProofInstance,
} from '../../wasm/daw_dsp.js';
import type { ProofChamberInstance } from '../../wasm/proof_chamber.js';

const DAW_DSP_WASM_URL = '/wasm/daw-dsp/daw_dsp_bg.wasm';
const PROOF_CHAMBER_WASM_URL = '/wasm/proof-chamber/proof_chamber_bg.wasm';

/** One device's saved parameters, in the order its offline instance receives them. */
export type ReplayedParameters = readonly (readonly [string, number])[];

type MeasuredEngine = {
    free(): void;
};

type LatencyProbe<Engine extends MeasuredEngine> = {
    create(sampleRate: number): Engine;
    apply(engine: Engine, name: string, value: number): void;
    read(engine: Engine): number;
};

/**
 * The glue is a realm singleton: `initSync` instantiates the compiled module
 * once per realm and returns the existing instance on every later call, so the
 * main thread and every worklet run the same binary from the same URL. The
 * glue is imported at call time so the AudioEngine barrels still evaluate
 * where the wasm cannot load.
 */
async function loadDawDsp() {
    const glue = await import('../../wasm/daw_dsp.js');
    glue.initSync({ module: await fetchCompiledWasmModule(DAW_DSP_WASM_URL) });
    return glue;
}

async function loadProofChamber() {
    const glue = await import('../../wasm/proof_chamber.js');
    glue.initSync({ module: await fetchCompiledWasmModule(PROOF_CHAMBER_WASM_URL) });
    return glue;
}

function measure<Engine extends MeasuredEngine>(
    probe: LatencyProbe<Engine>,
    parameters: ReplayedParameters,
    sampleRate: number
): number {
    const engine = probe.create(sampleRate);
    try {
        for (const [name, value] of parameters) {
            probe.apply(engine, name, value);
        }
        return probe.read(engine);
    } finally {
        engine.free();
    }
}

/**
 * A latent built-in device's latency in frames at `sampleRate`, read from a
 * throwaway engine of the device's own type after the parameters its offline
 * instance receives, written through the same translation its worklet applies.
 * The engine is freed before this returns, whatever happens.
 */
export async function measureLatentDeviceLatency(
    deviceType: LatentBuiltinDeviceType,
    parameters: ReplayedParameters,
    sampleRate: number
): Promise<number> {
    if (deviceType !== 'dutch-oven') {
        return measureDawDspDeviceLatency(deviceType, parameters, sampleRate);
    }
    const proofChamber = await loadProofChamber();
    return measure<ProofChamberInstance>(
        {
            create: (rate) => new proofChamber.ProofChamberInstance(rate),
            apply: applyProofChamberParam,
            read: (engine) => engine.get_latency(),
        },
        parameters,
        sampleRate
    );
}

async function measureDawDspDeviceLatency(
    deviceType: Exclude<LatentBuiltinDeviceType, 'dutch-oven'>,
    parameters: ReplayedParameters,
    sampleRate: number
): Promise<number> {
    const glue = await loadDawDsp();
    switch (deviceType) {
        case 'grinder':
            return measure<GrinderInstance>(
                {
                    create: (rate) => new glue.GrinderInstance(rate),
                    apply: applyGrinderParam,
                    read: (engine) => engine.get_latency_samples(),
                },
                parameters,
                sampleRate
            );
        case 'gluten':
            return measure<GlutenInstance>(
                {
                    create: (rate) => new glue.GlutenInstance(rate),
                    apply: applyGlutenParam,
                    read: (engine) => engine.get_latency_samples(),
                },
                parameters,
                sampleRate
            );
        case 'crust':
            return measure<CrustInstance>(
                {
                    create: (rate) => new glue.CrustInstance(rate),
                    apply: applyCrustParam,
                    read: (engine) => engine.get_latency_samples(),
                },
                parameters,
                sampleRate
            );
        case 'bacteria':
            return measure<BacteriaInstance>(
                {
                    create: (rate) => {
                        const corrected = parameters.some(
                            ([name, value]) =>
                                name === BACTERIA_LINEAR_CROSSOVER_REVISION_KEY &&
                                isCorrectedBacteriaLinearCrossoverRevision(value)
                        );
                        if (corrected) {
                            return glue.BacteriaInstance.with_corrected_linear_crossover(rate);
                        }
                        return new glue.BacteriaInstance(rate);
                    },
                    apply: applyBacteriaParam,
                    read: (engine) => engine.get_latency_samples(),
                },
                parameters,
                sampleRate
            );
        case 'proof':
            return measure<ProofInstance>(
                {
                    create: (rate) => new glue.ProofInstance(rate),
                    apply: (engine, name, value) => applyProofParam(engine, name, value),
                    read: (engine) => engine.get_latency_samples(),
                },
                parameters,
                sampleRate
            );
        case 'knead':
            break;
    }
    return measure<KneadInstance>(
        {
            create: (rate) => new glue.KneadInstance(rate),
            apply: applyKneadParam,
            read: (engine) => engine.get_latency_samples(),
        },
        parameters,
        sampleRate
    );
}
