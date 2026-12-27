import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import { asBaseAudioContext, createMockAudioContext, MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';
import { getBuiltinPlugins, getPluginById } from '#/modules/Arrangement/useCases';

import { applyParams } from '../../repositories/applyParams';
import { createOfflineDeviceNode } from '../../repositories/deviceNodeFactory';
import { estimateRenderTailSeconds, MAX_AUTO_TAIL_SECONDS } from '../estimateRenderTailSeconds';

/**
 * Descriptor/estimator cross-conformance for declared device tails.
 *
 * `estimateRenderTailSeconds` mirrors `DeviceTailDeclaration` structurally
 * instead of importing it, because a pure service cannot reach into another
 * module's models. That duplication is sanctioned but can drift, so this spec
 * feeds every real descriptor's declaration through the real evaluator.
 *
 * Review round 1 showed the original spec was too weak in two ways, and both
 * gaps hid a real defect:
 *
 *  - it only asked whether a declared tail evaluates non-zero, never whether
 *    the parameter it cites reaches any DSP. `builtin-reverb` once cited
 *    `rev-decay` while its impulse was baked fixed, reserving 8 s of dead air
 *    for "Ambient Wash" presets; today the knob re-renders the impulse (the
 *    snapshot observes the convolver buffer swap), and the declaration follows
 *    the rendered decay;
 *  - it only iterated devices that already declare a tail, so a device that
 *    *lost* its declaration was invisible. The four `builtin-synth` variants
 *    inherit nothing from the base descriptor and silently went back to a tail
 *    of zero.
 *
 * The guards below close both: a declared parameter must demonstrably move the
 * DSP, and a device with a release-like parameter must either declare a tail or
 * be listed as exempt with a reason.
 */

beforeAll(() => {
    // `createReverb` builds its impulse response with `new AudioBuffer(...)`,
    // which jsdom does not provide.
    if (typeof globalThis.AudioBuffer === 'undefined') {
        globalThis.AudioBuffer = MockAudioBuffer as unknown as typeof AudioBuffer;
    }
});

/** Builds the projection `getAutoDetectedTailSeconds` hands to the estimator. */
function tailForDevice(
    deviceType: string,
    parameterValues: Record<string, number> = {},
    deviceState?: unknown,
    automatedParameterIds: readonly string[] = []
): number {
    return estimateRenderTailSeconds([
        {
            devices: [
                {
                    type: deviceType,
                    parameterValues,
                    deviceState,
                    automatedParameterIds,
                    bypassed: false,
                    tail: getPluginById(deviceType)?.tail,
                },
            ],
        },
    ]).seconds;
}

/** Tail for one track carrying `deviceTypes` in series, at their declared defaults. */
function tailForChain(deviceTypes: readonly string[]): number {
    return estimateRenderTailSeconds([
        {
            devices: deviceTypes.map((type) => ({
                type,
                parameterValues: {},
                bypassed: false,
                tail: getPluginById(type)?.tail,
            })),
        },
    ]).seconds;
}

/** Every parameter id a declaration reads, excluding pure constants. */
function citedParameterIds(tail: NonNullable<ReturnType<typeof getPluginById>>['tail']): string[] {
    if (!tail) {
        return [];
    }
    if (tail.kind === 'fixed') {
        return tail.predelayMsParameterId === undefined ? [] : [tail.predelayMsParameterId];
    }
    if (tail.kind === 'decaySeconds' || tail.kind === 'mappedDecaySeconds') {
        return [tail.parameterId, ...(tail.predelayMsParameterId === undefined ? [] : [tail.predelayMsParameterId])];
    }
    if (tail.kind === 'mappedFeedbackLoop') {
        return [tail.feedbackParameterId];
    }
    if (tail.kind === 'parallel') {
        return tail.tails.flatMap(citedParameterIds);
    }
    if (tail.kind === 'stateFeedbackLoop') {
        return [];
    }
    return [tail.loopParameterId, tail.feedbackParameterId];
}

/** Parameters whose automation means a zero state snapshot is not a stable gate. */
function automatableEnabledParameterIds(tail: NonNullable<ReturnType<typeof getPluginById>>['tail']): string[] {
    if (!tail) {
        return [];
    }
    if (tail.kind === 'parallel') {
        return tail.tails.flatMap(automatableEnabledParameterIds);
    }
    if (tail.kind !== 'stateFeedbackLoop' || tail.automatableEnabledParameterId === undefined) {
        return [];
    }
    return [tail.automatableEnabledParameterId];
}

/**
 * Snapshot of every settable audio value on a device node, so a parameter that
 * moves nothing is detectable without knowing the device's internals.
 */
const bufferIdentityIds = new WeakMap<object, string>();
let bufferIdentityCounter = 0;

function snapshotNode(nodes: readonly object[]): string {
    return JSON.stringify(
        nodes.map((node) => {
            const entries: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
                if (typeof value === 'number') {
                    entries[key] = value;
                    continue;
                }
                // A ConvolverNode's impulse re-render moves the DSP by swapping
                // `buffer` — no number or AudioParam changes — so the swap's
                // identity is the movement signal (issue #3731's rev-decay).
                // String(value) is identical for every instance, so each buffer
                // gets a stable per-instance id.
                if (key === 'buffer' && value && typeof value === 'object') {
                    let bufferId = bufferIdentityIds.get(value);
                    if (bufferId === undefined) {
                        bufferIdentityCounter += 1;
                        bufferId = String(bufferIdentityCounter);
                        bufferIdentityIds.set(value, bufferId);
                    }
                    entries[key] = `buffer-${bufferId}`;
                    continue;
                }
                const audioParam = value as { value?: unknown } | null;
                if (audioParam && typeof audioParam === 'object' && typeof audioParam.value === 'number') {
                    entries[key] = audioParam.value;
                }
            }
            return entries;
        })
    );
}

/**
 * Devices whose DSP runs outside the Web Audio graph (Rust crates, Faust, wasm)
 * cannot be driven by guard (a), so each names the file and the exact text that
 * consumes its tail parameter — and the spec opens that file and looks for it.
 *
 * Naming the source in prose alone would go stale silently on any Rust or Faust
 * rename; reading it turns the claim into a check.
 */
const OFF_GRAPH_TAIL_ATTESTATION: Record<string, { file: string; consumes: string | readonly string[] }> = {
    // `decay` is the unitless 0..0.999 coefficient the descriptor declares, and
    // the FDN converts it to an RT60 in seconds itself via `decay_to_rt60_seconds`,
    // so the knob's full travel reaches the engine's full ~0.1..30 s range.
    //
    // This comment used to say the opposite — that the FDN read the value as raw
    // seconds and the knob therefore topped out near 1 s. That was true once and
    // is not any more; the conversion now lives at the engine boundary and both
    // sides are pinned (`fdn.rs` tests, plus the Rust/TS parity spec). The stale
    // wording is worth calling out because prose describing a fixed defect as
    // live is how a closed finding gets re-opened by someone auditing comments.
    'dutch-oven': { file: 'crates/proof-chamber/src/fdn.rs', consumes: 'decay_to_rt60_seconds' },
    'faust-zita-rev1-reverb': {
        file: 'src/modules/PluginHost/useCases/faustEngine/dsp/zita-rev1.dsp',
        consumes: 'hslider("decay_time"',
    },
    'faust-spring-reverb': {
        file: 'src/modules/PluginHost/useCases/faustEngine/dsp/spring-reverb.dsp',
        consumes: 'hslider("decay"',
    },
    'faust-tape-delay': {
        file: 'src/modules/PluginHost/useCases/faustEngine/dsp/tape-delay.dsp',
        consumes: 'hslider("feedback"',
    },
    'faust-rhodes': {
        file: 'src/modules/PluginHost/useCases/faustEngine/dsp/rhodes.dsp',
        consumes: 'hslider("body_decay"',
    },
    'faust-fm-synth': {
        file: 'src/modules/PluginHost/useCases/faustEngine/dsp/fm-synth.dsp',
        consumes: ['hslider("op1_release"', 'hslider("op2_release"', 'hslider("op3_release"', 'hslider("op4_release"'],
    },
    'faust-supersaw-unison': {
        file: 'src/modules/PluginHost/useCases/faustEngine/dsp/supersaw-unison.dsp',
        consumes: 'hslider("release"',
    },
    'faust-minimoog-lead': {
        file: 'src/modules/PluginHost/useCases/faustEngine/dsp/minimoog-lead.dsp',
        consumes: 'hslider("release"',
    },
    'faust-morphing-synth': {
        file: 'src/modules/Synth/useCases/dsp/morphing-synth.dsp',
        consumes: 'hslider("release"',
    },
    'faust-physical-model-string': {
        file: 'src/modules/Synth/useCases/dsp/physical-model-string.dsp',
        consumes: 'hslider("damping"',
    },
    // `ampRelease` on the descriptor reaches the engine as snake_case.
    fermenter: { file: 'crates/daw-dsp/src/fermenter/layer.rs', consumes: '"amp_release"' },
    'builtin-crumbs': { file: 'crates/daw-dsp/src/crumbs/engine/params.rs', consumes: 'CrumbsParam::Release' },
    'builtin-synth': { file: 'src/modules/Synth/useCases/getSynthParamsFromDevices.ts', consumes: "'release'" },
    'builtin-synth-mellotron': {
        file: 'src/modules/Synth/useCases/getSynthParamsFromDevices.ts',
        consumes: "'release'",
    },
    'builtin-synth-strings': { file: 'src/modules/Synth/useCases/getSynthParamsFromDevices.ts', consumes: "'release'" },
    'builtin-synth-808bass': { file: 'src/modules/Synth/useCases/getSynthParamsFromDevices.ts', consumes: "'release'" },
    'builtin-synth-brass': { file: 'src/modules/Synth/useCases/getSynthParamsFromDevices.ts', consumes: "'release'" },
};

/**
 * Devices carrying a release/decay-shaped parameter that deliberately declare no
 * tail. Each needs a reason, so "we forgot" cannot masquerade as "not needed".
 */
const NO_TAIL_EXEMPTIONS: Record<string, string> = {
    'builtin-compressor': 'release shapes gain recovery, not a sounding tail',
    'builtin-sidechain-compressor': 'release shapes gain recovery, not a sounding tail',
    'builtin-limiter': 'release shapes gain recovery, not a sounding tail',
    'builtin-gate': 'release shapes the gate envelope, not a sounding tail',
    'faust-brick-wall-limiter': 'release shapes gain recovery, not a sounding tail',
    'faust-1176-compressor': 'release shapes gain recovery, not a sounding tail',
    'faust-noise-gate': 'release shapes the gate envelope, not a sounding tail',
    crust: 'limiter release, not a sounding tail',
    proof: 'mastering limiter release, not a sounding tail',
    gluten: 'bus-compressor release, not a sounding tail',
    bacteria: 'per-band dynamics release, not a sounding tail',
    grinder: 'amp/cab model has no decaying tail past its input',
    'builtin-drum-kit': 'one-shot samples end within the rendered region',
    'builtin-drum-machine-808': 'one-shot samples end within the rendered region',
    'builtin-drum-machine-analog': 'one-shot samples end within the rendered region',
    'builtin-drum-machine-electronic': 'one-shot samples end within the rendered region',
    'builtin-drum-machine-acoustic': 'one-shot samples end within the rendered region',
    levain: 'orchestral samples end within the rendered region',
    'grand-boule': 'physical-model ring-out is bounded by its note release',
};

const TAIL_SHAPED_PARAMETER = /^(release|decay|reverb|delay)|(_|-)?(release|decay)$/i;

describe('device tail declarations — descriptor/estimator conformance', () => {
    it('gives every tail-declaring device a non-zero tail at its declared defaults', () => {
        const declaring = getBuiltinPlugins().filter((plugin) => plugin.tail !== undefined);

        // Guards the test itself: if the field were dropped from every
        // descriptor this would be vacuously true.
        expect(declaring.length).toBeGreaterThanOrEqual(8);

        const tailsAtDefaults = declaring.map((plugin) => [plugin.id, tailForDevice(plugin.id)] as const);
        const zeroTails = tailsAtDefaults.filter(([, seconds]) => seconds <= 0);
        expect(zeroTails).toEqual([]);
    });

    it('resolves every declared parameter id against the device that declares it', () => {
        const unresolved: string[] = [];

        for (const plugin of getBuiltinPlugins()) {
            const parameterIds = new Set(plugin.parameters.map((parameter) => parameter.id));
            for (const parameterId of citedParameterIds(plugin.tail)) {
                if (!parameterIds.has(parameterId)) {
                    unresolved.push(`${plugin.id}.${parameterId}`);
                }
            }
        }

        expect(unresolved).toEqual([]);
    });

    it('resolves every automated state-tail gate to an automatable device parameter', () => {
        const invalid: string[] = [];

        for (const plugin of getBuiltinPlugins()) {
            for (const parameterId of automatableEnabledParameterIds(plugin.tail)) {
                const parameter = plugin.parameters.find((candidate) => candidate.id === parameterId);
                if (!parameter?.automatable) {
                    invalid.push(`${plugin.id}.${parameterId}`);
                }
            }
        }

        expect(invalid).toEqual([]);
    });

    it('cites only parameters that actually move the DSP, for every graph-resident device', () => {
        const inert: string[] = [];

        for (const plugin of getBuiltinPlugins()) {
            const cited = citedParameterIds(plugin.tail);
            if (cited.length === 0) {
                continue;
            }

            const context = createMockAudioContext();
            const node = createOfflineDeviceNode({
                context: asBaseAudioContext(context),
                device: {},
                deviceType: plugin.id,
            });
            if (!node) {
                // Not a Web Audio graph device — covered by the attestation test.
                continue;
            }

            for (const parameterId of cited) {
                const declared = plugin.parameters.find((parameter) => parameter.id === parameterId);
                const low = declared?.minValue ?? 0;
                const high = declared?.maxValue ?? 1;

                applyParams(node, plugin.id, { [parameterId]: low });
                const atLow = snapshotNode(node.nodes);
                applyParams(node, plugin.id, { [parameterId]: high });
                const atHigh = snapshotNode(node.nodes);

                if (atLow === atHigh) {
                    inert.push(`${plugin.id}.${parameterId}`);
                }
            }
        }

        // A tail declaration that cites a knob no audio node reads reserves (or
        // truncates) export time on a number the user cannot hear.
        expect(inert).toEqual([]);
    });

    it('proves every off-graph tail parameter is still consumed by the source it cites', () => {
        const undocumented: string[] = [];
        const stale: string[] = [];

        for (const plugin of getBuiltinPlugins()) {
            if (!plugin.tail || citedParameterIds(plugin.tail).length === 0) {
                continue;
            }
            const context = createMockAudioContext();
            const isGraphDevice =
                createOfflineDeviceNode({
                    context: asBaseAudioContext(context),
                    device: {},
                    deviceType: plugin.id,
                }) !== null;
            if (isGraphDevice) {
                continue;
            }

            const attestation = OFF_GRAPH_TAIL_ATTESTATION[plugin.id];
            if (attestation === undefined) {
                undocumented.push(plugin.id);
                continue;
            }

            // Open the cited file. A Rust or Faust rename that orphans the
            // parameter fails here instead of leaving a comment that reads true.
            const absolute = resolve(process.cwd(), attestation.file);
            if (!existsSync(absolute)) {
                stale.push(`${plugin.id}: missing file ${attestation.file}`);
                continue;
            }
            const source = readFileSync(absolute, 'utf8');
            for (const consumes of [attestation.consumes].flat()) {
                if (!source.includes(consumes)) {
                    stale.push(`${plugin.id}: ${attestation.file} no longer contains ${consumes}`);
                }
            }
        }

        expect(undocumented).toEqual([]);
        expect(stale).toEqual([]);
    });

    it('makes every device with a release-shaped parameter either declare a tail or be exempt', () => {
        const unaccounted: string[] = [];

        for (const plugin of getBuiltinPlugins()) {
            if (plugin.tail !== undefined) {
                continue;
            }
            const hasTailShapedParameter = plugin.parameters.some((parameter) =>
                TAIL_SHAPED_PARAMETER.test(parameter.id)
            );
            if (hasTailShapedParameter && NO_TAIL_EXEMPTIONS[plugin.id] === undefined) {
                unaccounted.push(plugin.id);
            }
        }

        // A device that quietly loses its declaration — as the synth variants
        // did — reads as "no tail" and is truncated on export.
        expect(unaccounted).toEqual([]);
    });

    it('pins all five new instrument render tails and their parameterized values', () => {
        expect(tailForDevice('faust-acid-bass-303')).toBe(0.05);
        expect(tailForDevice('faust-minimoog-lead')).toBe(0.3);
        expect(tailForDevice('faust-minimoog-lead', { release: 2 })).toBe(2);
        expect(tailForDevice('faust-morphing-synth')).toBe(0.5);
        expect(tailForDevice('faust-morphing-synth', { release: 1.2 })).toBe(1.2);
        expect(tailForDevice('faust-additive-synth')).toBe(0.5);

        // The physical string uses the longest delay-line loop at the minimum 44.1 kHz
        // render rate because note pitch is per-voice runtime state, never device.parameterValues.freq.
        expect(tailForDevice('faust-physical-model-string')).toBeCloseTo(7.2261, 4);
        expect(tailForDevice('faust-physical-model-string', { freq: 440 })).toBeCloseTo(7.2261, 4);
        expect(tailForDevice('faust-physical-model-string', { damping: 0.2 })).toBeCloseTo(15.7245, 3);
        expect(tailForDevice('faust-physical-model-string', { damping: 0 })).toBe(MAX_AUTO_TAIL_SECONDS);
    });

    it('propagates the base declaration to every generated synth variant', () => {
        for (const variantId of [
            'builtin-synth-mellotron',
            'builtin-synth-strings',
            'builtin-synth-808bass',
            'builtin-synth-brass',
        ]) {
            expect(getPluginById(variantId)?.tail, `${variantId} lost its inherited tail`).toEqual(
                getPluginById('builtin-synth')?.tail
            );
        }

        // Analog Strings sets release 1.2 explicitly; it must be reserved.
        expect(tailForDevice('builtin-synth-strings', { release: 1.2 })).toBe(1.2);
    });

    it('declares the built-in reverb tail from its rendered impulse decay', () => {
        // `applyReverbParams` re-renders the convolver impulse from the live
        // shape (#3731) and the decay envelope reaches -60 dB at the buffer
        // end, so the reserved tail is exactly the declared decay span plus
        // the honoured pre-delay.
        expect(tailForDevice('builtin-reverb', { 'rev-decay': 8, 'rev-predelay': 0 })).toBe(8);
        expect(tailForDevice('builtin-reverb', { 'rev-decay': 0.3, 'rev-predelay': 0 })).toBe(0.3);
        // Pre-delay is honoured by the DSP and does shift the tail.
        expect(tailForDevice('builtin-reverb', { 'rev-predelay': 200 })).toBeCloseTo(2.2, 6);
    });

    it('now reserves a tail for devices the old two-device switch ignored', () => {
        // `decay` is normalised: the law maps 0.8 onto 0.1 * (30/0.1)^0.8 = 9.587 s.
        // Reading it as raw seconds would have reserved 0.8 s for a ~9.6 s tail.
        expect(tailForDevice('dutch-oven', { decay: 0.8, predelay: 15 })).toBeCloseTo(9.602, 3);
        expect(tailForDevice('faust-zita-rev1-reverb', { decay_time: 7 })).toBe(7);
        expect(tailForDevice('faust-spring-reverb', { decay: 4 })).toBe(4);
        expect(tailForDevice('faust-tape-delay', { delay: 0.4, feedback: 0.5 })).toBeCloseTo(3.986, 3);
        expect(tailForDevice('builtin-convolution-reverb')).toBe(6);
        expect(tailForDevice('builtin-crumbs', { release: 2 })).toBe(2);
    });

    it('sizes a configured Toaster delay from its persisted kit state', () => {
        const configuredKitState = {
            version: 1,
            data: {
                kit: {
                    reverbMix: 0,
                    reverbDecay: 0.5,
                    delayMix: 1,
                    delayTime: 2_000,
                    delayFeedback: 0.95,
                },
            },
        };

        expect(tailForDevice('toaster', {}, configuredKitState)).toBe(MAX_AUTO_TAIL_SECONDS);
    });

    it('reserves a zero-snapshot Toaster delay only with actual automation-lane evidence', () => {
        const automatedLateKitState = {
            version: 1,
            data: {
                kit: {
                    reverbMix: 0,
                    reverbDecay: 0.5,
                    delayMix: 0,
                    delayTime: 2_000,
                    delayFeedback: 0.95,
                },
            },
        };

        expect(tailForDevice('toaster', {}, automatedLateKitState)).toBe(0);
        expect(tailForDevice('toaster', {}, automatedLateKitState, ['delayMix'])).toBe(MAX_AUTO_TAIL_SECONDS);
    });

    it('falls back from an unknown Toaster state version exactly as the kit codec does', () => {
        const unknownVersionState = {
            version: 99,
            data: {
                kit: {
                    reverbMix: 1,
                    reverbDecay: 0,
                    delayMix: 1,
                    delayTime: -10,
                    delayFeedback: 0,
                },
            },
        };

        expect(tailForDevice('toaster', {}, unknownVersionState)).toBe(tailForDevice('toaster'));
    });

    it('clamps finite Toaster state values with the same lower bounds as Rust', () => {
        const outOfRangeState = {
            version: 1,
            data: {
                kit: {
                    reverbMix: 1,
                    reverbDecay: -1,
                    delayMix: 0,
                    delayFeedback: 0,
                },
            },
        };

        expect(tailForDevice('toaster', {}, outOfRangeState)).toBeGreaterThan(0);
    });

    it('adds the tails of devices chained in series on one track', () => {
        // `buildDeviceChain` wires same-track devices in genuine series
        // (`prev.connect(dn.inputNode); prev = dn.outputNode`), so a delay feeding
        // a reverb is cascaded audio: the delay rings for its own tail, and the
        // reverb then needs its full decay to resolve the delay's LAST echo.
        const delayOnly = tailForChain(['builtin-delay']);
        const reverbOnly = tailForChain(['builtin-reverb']);

        // 0.25 s * ln(0.001)/ln(0.4) = 0.25 * 7.5388
        expect(delayOnly).toBeCloseTo(1.885, 3);
        expect(reverbOnly).toBe(2);

        // An entirely ordinary FX chain. Taking the max here truncates the export
        // by ~1.9 s, cutting the reverb's decay of the final echo.
        expect(tailForChain(['builtin-delay', 'builtin-reverb'])).toBeCloseTo(delayOnly + reverbOnly, 6);
        expect(tailForChain(['builtin-delay', 'builtin-reverb'])).toBeCloseTo(3.885, 3);
    });

    it('composes in chain order-independently and ignores untailed devices in the chain', () => {
        const both = tailForChain(['builtin-delay', 'builtin-reverb']);

        expect(tailForChain(['builtin-reverb', 'builtin-delay'])).toBeCloseTo(both, 6);
        // An EQ between them declares no tail and must not change the total.
        expect(tailForChain(['builtin-delay', 'builtin-eq', 'builtin-reverb'])).toBeCloseTo(both, 6);
    });

    it('leaves devices with no tail declaration at zero', () => {
        expect(tailForDevice('builtin-eq')).toBe(0);
        expect(getPluginById('builtin-eq')?.tail).toBeUndefined();
    });
});
