import { describe, it, expect, vi } from 'vitest';

import { getBuiltinPlugins } from '#/modules/Arrangement/useCases';

import { asBaseAudioContext, createMockAudioContext } from '../../../../../helpers/__tests__/audioContext.mock';
import { isCrustDevice } from '../../../engine/CrustNode';
import { FERMENTER_AUTOMATION_PARAM_IDS, isFermenterDevice } from '../../../engine/FermenterNode';
import { GRAND_BOULE_AUTOMATION_PARAM_IDS, isGrandBouleDevice } from '../../../engine/GrandBouleNode';
import { isGrinderDevice } from '../../../engine/GrinderNode';
import { PROOF_CHAMBER_AUTOMATION_PARAM_IDS, isProofChamberDevice } from '../../../engine/ProofChamberNode';
import { isProofDevice } from '../../../engine/ProofNode';
import { TOASTER_AUTOMATION_PARAM_IDS, isToasterDevice } from '../../../engine/ToasterNode';
import { isTransientShaperDevice, isTransientShaperParameter } from '../../../engine/TransientShaperNode';
import { isCrustOfflineParameter } from '../../../models/CrustOfflineAutomation';
import { isGrinderAudioParam } from '../../../models/GrinderRuntimeControl';
import { PROOF_AUTOMATION_PARAM_IDS } from '../../../models/ProofAutomationParams';
import { resolveDeviceCurveWriteTargets, resolveDeviceParamTargets } from '../../../services/deviceResolution';
import { createOfflineDeviceNode } from '../../deviceNodeFactory';
import { FaustDeviceStrategy } from '../../deviceStrategy/FaustDeviceStrategy';
import { NATIVE_DSP_DEVICE_FACTORIES, type NativeDspNode } from '../../deviceStrategy/nativeDspDeviceFactories';
import { NativeDspDeviceStrategy } from '../../deviceStrategy/NativeDspDeviceStrategy';
import { WebAudioDeviceStrategy } from '../../deviceStrategy/WebAudioDeviceStrategy';

import {
    DEVICE_LEVEL_OFFLINE_AUTOMATION_EXEMPTIONS,
    NO_DESCRIPTOR_NATIVE_DEVICE_TYPES,
    PARAMETER_LEVEL_OFFLINE_AUTOMATION_EXEMPTIONS,
} from './offlineAutomationExemptions';

function makeAudioParamStub() {
    return { value: 0, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() };
}

/**
 * The nodes that expose an offline automation capability — a
 * `scheduleParam`/`acceptsScheduledParam` pair or a contract-derived
 * `offlineAutomationParam` lookup — each paired with its own capability
 * predicate or ordinal map from the node module.
 * This is the *capability* side of the census; the *expectation* side is
 * `offlineAutomationExemptions.ts`, and the whole point is that they are
 * different files with different authors.
 *
 * **Be clear about which half of this census is load-bearing.**
 *
 * The *device-level* half is tautological and is not a capability check. This
 * table decides which branch the walk takes, so for a device absent from it the
 * strategy is constructed with no capability surface and returns null by
 * construction — `null === null`. It is a **population** guard: it proves the
 * enumeration reached the device and that the device carries a reason, not that
 * the device is genuinely incapable. A node that grew a `scheduleParam` or an
 * `offlineAutomationParam` without being added here would still be counted
 * device-level and nothing would red. Closing that needs a real AudioContext
 * and a real worklet, which Vitest does not have.
 *
 * The *parameter-level* half — this spec's subject — is not tautological,
 * because the verdict and the expectation come from different files: the
 * capability predicates below versus `offlineAutomationExemptions.ts`.
 *
 * One more thing not to overstate: ordinal-backed entries re-implement
 * `acceptsScheduledParam` as `Object.hasOwn(map, name)` rather than calling the node's own, which is
 * created inside `createFermenterNode` and unreachable here. What is shipped
 * and under test is the **capability map**; the predicate around it is restated.
 * Fermenter's map ordinals are pinned against the real binary by
 * `wasm/__tests__/dawDspFermenterAutomationOrdinals.spec.ts`.
 */
type OfflineAutomationCapability = {
    accepts: (deviceId: string) => boolean;
    acceptsParameter: (name: string) => boolean;
    kind: 'segments' | 'audioParam';
};

const AUTOMATION_CAPABLE_NODES: ReadonlyArray<OfflineAutomationCapability> = [
    {
        accepts: isFermenterDevice,
        acceptsParameter: (name) => Object.hasOwn(FERMENTER_AUTOMATION_PARAM_IDS, name),
        kind: 'segments',
    },
    {
        accepts: isToasterDevice,
        acceptsParameter: (name) => Object.hasOwn(TOASTER_AUTOMATION_PARAM_IDS, name),
        kind: 'segments',
    },
    {
        accepts: isProofChamberDevice,
        acceptsParameter: (name) => Object.hasOwn(PROOF_CHAMBER_AUTOMATION_PARAM_IDS, name),
        kind: 'segments',
    },
    {
        accepts: isGrandBouleDevice,
        acceptsParameter: (name) => Object.hasOwn(GRAND_BOULE_AUTOMATION_PARAM_IDS, name),
        kind: 'segments',
    },
    {
        accepts: isTransientShaperDevice,
        acceptsParameter: isTransientShaperParameter,
        kind: 'segments',
    },
    {
        accepts: isProofDevice,
        acceptsParameter: (name) => Object.hasOwn(PROOF_AUTOMATION_PARAM_IDS, name),
        kind: 'segments',
    },
    { accepts: isGrinderDevice, acceptsParameter: isGrinderAudioParam, kind: 'audioParam' },
    { accepts: isCrustDevice, acceptsParameter: isCrustOfflineParameter, kind: 'segments' },
];

type NativeDspCensus = {
    verdicts: number;
    deviceLevelExemptions: number;
    parameterLevelExemptions: number;
    /** Pairs with no binding and no exemption row — the census's whole purpose. */
    uncovered: string[];
    /** Pairs that resolve a binding while still carrying an exemption row. */
    rottenExemptions: string[];
    noDescriptorFactories: string[];
    coveredPairs: string[];
    perDevice: Map<string, { covered: number; exempt: number; deviceLevel: boolean }>;
};

/**
 * Population from the registry production uses — `NATIVE_DSP_DEVICE_FACTORIES`
 * crossed with the `automatable: true` parameters each factory's
 * `getBuiltinPlugins()` descriptor declares — never from a list in this file
 * and never from the ordinal maps under test.
 */
function walkNativeDspCensus(): NativeDspCensus {
    const plugins = getBuiltinPlugins();
    const census: NativeDspCensus = {
        verdicts: 0,
        deviceLevelExemptions: 0,
        parameterLevelExemptions: 0,
        uncovered: [],
        rottenExemptions: [],
        noDescriptorFactories: [],
        coveredPairs: [],
        perDevice: new Map(),
    };
    const unexpectedBindingKinds: string[] = [];
    const unexpectedAudioParamTargets: string[] = [];

    for (const factory of NATIVE_DSP_DEVICE_FACTORIES) {
        const descriptors = plugins.filter((plugin) => factory.matches(plugin.id));
        if (descriptors.length === 0) {
            census.noDescriptorFactories.push(factory.type);
            continue;
        }

        const capability = AUTOMATION_CAPABLE_NODES.find((entry) =>
            descriptors.some((descriptor) => entry.accepts(descriptor.id))
        );
        const deviceLevel = capability === undefined;
        const audioParams = new Map<string, AudioParam>();
        // The real strategy, but note which way the causality runs: for a
        // device absent from AUTOMATION_CAPABLE_NODES this file supplies no
        // capability surface, so the null below is this file's decision, not
        // the device's. Only the parameter-level branch asks a question whose
        // answer this file does not already contain.
        let capabilitySurface: Pick<
            NativeDspNode,
            'acceptsScheduledParam' | 'scheduleParam' | 'offlineAutomationParam'
        > = {};
        if (capability?.kind === 'segments') {
            capabilitySurface = {
                acceptsScheduledParam: capability.acceptsParameter,
                scheduleParam: vi.fn(),
            };
        } else if (capability?.kind === 'audioParam') {
            const acceptsParameter = capability.acceptsParameter;
            capabilitySurface = {
                offlineAutomationParam: (name) => {
                    if (!acceptsParameter(name)) {
                        return null;
                    }
                    const existing = audioParams.get(name);
                    if (existing) {
                        return existing;
                    }
                    const param = makeAudioParamStub() as unknown as AudioParam;
                    audioParams.set(name, param);
                    return param;
                },
            };
        }
        const strategy = new NativeDspDeviceStrategy({
            workletNode: {} as AudioWorkletNode,
            ready: Promise.resolve({}),
            ...capabilitySurface,
        });

        const tally = { covered: 0, exempt: 0, deviceLevel };
        for (const descriptor of descriptors) {
            for (const parameter of descriptor.parameters) {
                if (!parameter.automatable) {
                    continue;
                }
                const pair = `${factory.type}:${parameter.id}`;
                const binding = strategy.resolveOfflineAutomation(parameter.id);
                const exemption = deviceLevel
                    ? DEVICE_LEVEL_OFFLINE_AUTOMATION_EXEMPTIONS[factory.type]
                    : PARAMETER_LEVEL_OFFLINE_AUTOMATION_EXEMPTIONS[factory.type]?.[parameter.id];

                if (binding) {
                    if (binding.kind !== capability?.kind) {
                        unexpectedBindingKinds.push(pair);
                    }
                    if (
                        binding.kind === 'audioParam' &&
                        binding.targets[0]?.audioParam !== audioParams.get(parameter.id)
                    ) {
                        unexpectedAudioParamTargets.push(pair);
                    }
                    census.verdicts += 1;
                    census.coveredPairs.push(pair);
                    tally.covered += 1;
                    if (exemption !== undefined) {
                        census.rottenExemptions.push(pair);
                    }
                    continue;
                }
                tally.exempt += 1;
                if (exemption === undefined) {
                    census.uncovered.push(pair);
                    continue;
                }
                if (deviceLevel) {
                    census.deviceLevelExemptions += 1;
                } else {
                    census.parameterLevelExemptions += 1;
                }
            }
        }
        census.perDevice.set(factory.type, tally);
    }

    expect(unexpectedBindingKinds).toEqual([]);
    expect(unexpectedAudioParamTargets).toEqual([]);
    return census;
}

/**
 * OE-3 class guard. Offline device-param automation used to resolve only via a
 * hardcoded param map plus three opt-in native nodes, so any other device
 * (notably every Faust plugin) rendered its parameter automation frozen. The
 * scheduler now asks each device through the single `resolveOfflineAutomation`
 * capability. These specs enumerate the device registry rather than a hand list
 * and assert every offline-automation backend answers that capability, so the
 * allow-list class cannot silently regrow.
 */
describe('offline device-param automation capability coverage', () => {
    it('surfaces every built-in Web Audio family’s automatable params through the capability, faithful to the offline map', () => {
        const context = asBaseAudioContext(createMockAudioContext());
        const covered: string[] = [];

        for (const descriptor of getBuiltinPlugins()) {
            const automatableParamIds = descriptor.parameters
                .filter((param) => param.automatable)
                .map((param) => param.id);
            if (automatableParamIds.length === 0) {
                continue;
            }

            // Native / Faust / instrument families are not built by the Web Audio
            // node factory; they are covered by their own backends below.
            let node;
            try {
                node = createOfflineDeviceNode({ context, deviceType: descriptor.id });
            } catch {
                continue;
            }
            if (!node) {
                continue;
            }

            const strategy = new WebAudioDeviceStrategy(node, descriptor.id);
            covered.push(descriptor.id);

            for (const parameterId of automatableParamIds) {
                const mapResolvesTarget = resolveDeviceParamTargets(descriptor.id, parameterId, node).length > 0;
                const curveWriteTargets = resolveDeviceCurveWriteTargets(descriptor.id, parameterId, node);
                const binding = strategy.resolveOfflineAutomation(parameterId);
                // The capability is the sole resolution path: it answers a binding
                // exactly when the family exposes an AudioParam target or a
                // frame-addressed curve pair, and never a silent scheduler-side
                // decision.
                expect(binding !== null).toBe(mapResolvesTarget || curveWriteTargets !== null);
                let expectedBindingKind: string | null = null;
                if (binding !== null) {
                    expectedBindingKind = curveWriteTargets === null ? 'audioParam' : 'curveWrite';
                }
                expect(binding?.kind ?? null).toBe(expectedBindingKind);
            }

            node.dispose?.();
        }

        // The enumeration is live and reaches the core mapped families rather than
        // vacuously skipping everything.
        expect(covered).toEqual(
            expect.arrayContaining([
                'builtin-eq',
                'builtin-compressor',
                'builtin-delay',
                'builtin-filter',
                'builtin-gain',
            ])
        );
    });

    it('resolves a built-in Web Audio parameter to its real AudioParam target', () => {
        const context = asBaseAudioContext(createMockAudioContext());
        const node = createOfflineDeviceNode({ context, deviceType: 'builtin-filter' });
        if (!node) {
            throw new Error('expected a builtin-filter offline node');
        }
        const filterNode = node.namedNodes?.filter as unknown as { frequency: AudioParam } | undefined;
        if (!filterNode) {
            throw new Error('expected a named filter node');
        }
        const filterFrequency = filterNode.frequency;
        const strategy = new WebAudioDeviceStrategy(node, 'builtin-filter');

        const binding = strategy.resolveOfflineAutomation('filter-cutoff');

        expect(binding?.kind).toBe('audioParam');
        expect(binding?.kind === 'audioParam' && binding.targets[0]?.audioParam).toBe(filterFrequency);
        expect(strategy.resolveOfflineAutomation('not-a-parameter')).toBeNull();
    });

    it('gives every native factory × automatable-parameter pair a verdict or an independently-authored exemption row', () => {
        const census = walkNativeDspCensus();

        // (ii) A verdict per pair, and the exemption table is the *other* source.
        // This assertion used to read `Object.hasOwn(map, id) === Object.hasOwn(map, id)`
        // — the census sourced its expectation from the very allow-list it
        // claimed to police, which is the example ADR 0015 opens with. The
        // expectation now comes from `offlineAutomationExemptions.ts`, which no
        // production code reads, so the two sides can disagree.
        expect(census.uncovered).toEqual([]);
        expect(census.rottenExemptions).toEqual([]);

        // (iv) The two classes are counted separately. A census reporting one
        // total hides the entire parameter-level class: a device passes a
        // per-device census the moment it schedules a single parameter, which is
        // how Fermenter's ninety survived the last census design.
        //
        // These three exact counts are also the presence pin for the two empty
        // assertions above (ADR 0015 rule 4). A walk that went blind reaches
        // zero pairs and cannot produce the pinned counts below, so
        // `uncovered === []` cannot
        // be satisfied by an empty extraction — the shape that let a device-write
        // census spend 41 commits comparing nothing against a four-element
        // expectation.
        //
        // 21 → 107 verdicts and 105 → 19 parameter-level exemptions: 86 of
        // Fermenter's remaining parameters were bound (AC-4). The device-level
        // count is untouched, which is the point of counting the two classes
        // apart — parameter-level work must not move a device-level number.
        //
        // 107 → 109 verdicts and 19 → 17 parameter-level exemptions, and those
        // two must move together by the same amount: `verdicts` counts pairs
        // that resolve a *binding*, so a parameter changing class from exempt to
        // bound leaves this pair total up one and that exemption total down one.
        // The two parameters are `portamentoMode` and `grainPanSpread`, both of
        // which were exempt only because the engine discarded what they said —
        // `Layer::portamento_time_for_note_on` and the generalised stereo
        // restoration in `Voice::render` now read them.
        // Grand Boule's five automatable parameters now share its offline
        // worklet scheduling path, so 109 covered pairs becomes 114.
        // Grinder's 11 contract-derived a-rate AudioParams now bind through its
        // node, so 137 covered pairs becomes 148.
        // Proof output_gain now binds through its scheduled segment path, and
        // Crust Sat Mix adds one covered pair, so 148 covered pairs becomes 150.
        expect(census.verdicts).toBe(150);
        // Moving Grand Boule out of the device-level class removes its five
        // parameter pairs from that count.
        // 182 → 180: #2076 removed the bacteria `morphX`/`morphY` descriptor
        // entries, taking their two device-level-exempt pairs with them.
        // Retiring inert breakdown depth removes one more exempt pair. Grinder
        // Channel and Engine Mode are no longer automatable, so their two
        // pairs leave this offline-only census while safe controls remain in
        // the descriptor contract. Gluten Lookahead also leaves the census
        // because changing it alters latency. Crust Lookahead and True Peak,
        // and Bacteria crossover mode and band count also change latency.
        // Grinder's 39 automatable pairs leave the device-level class: 11 are
        // covered through its AudioParam contract and 28 carry parameter-level
        // rows, so 172 device-level pairs becomes 133.
        // Proof's three automatable pairs leave that class too: output_gain is
        // covered and two carry parameter-level rows. Crust's 14 automatable
        // pairs also leave this class, so 133 becomes 116 (Proof -3, Crust -14).
        expect(census.deviceLevelExemptions).toBe(116);
        // Dutch Oven's 21 named residuals now carry pinned additive ordinals.
        // Toaster swing remains in the distinct host note-timing route.
        // Grinder's 28 message-port parameters join that class: 2 + 28 = 30.
        // Proof adds two rows (input_gain, lim_ceiling) and Crust contributes
        // 13 residual rows, so 30 becomes 45.
        expect(census.parameterLevelExemptions).toBe(45);

        // (v) Every native factory now has a descriptor. This stays a separate
        // census class because an undescribed factory falls outside both the
        // parameter range and automation laws; neither exemption table may hide
        // it.
        expect(census.noDescriptorFactories).toEqual([...NO_DESCRIPTOR_NATIVE_DEVICE_TYPES]);
    });

    it('counts Fermenter’s own coverage as the parameter-level class, not as a covered device', () => {
        const census = walkNativeDspCensus();
        const fermenter = census.perDevice.get('fermenter');

        // The subject of SPEC-parameter-automation-coverage, stated as a number
        // the census can defend rather than a sentence in a header. Fermenter
        // declares 105 automatable parameters. 104 now carry offline ordinals;
        // the one that does not is an absence of *engine behaviour* — see its
        // row in `offlineAutomationExemptions.ts` — rather than a parameter that
        // renders frozen in a bounce while the monitor rides it.
        expect(fermenter).toEqual({ covered: 104, exempt: 1, deviceLevel: false });
        // Spot-checks on both sides of the move, so a regression that reverted
        // the binding en masse cannot satisfy the totals by shifting a count.
        // `oscWaveform` came across in an earlier PR; `additiveTilt` is the most
        // expensive setter in the newly bound set and `grainPanSpread` the last
        // ordinal, so a truncated table loses it first.
        for (const paramId of ['oscWaveform', 'additiveTilt', 'grainPanSpread']) {
            expect(census.coveredPairs).toContain(`fermenter:${paramId}`);
            expect(Object.hasOwn(PARAMETER_LEVEL_OFFLINE_AUTOMATION_EXEMPTIONS.fermenter ?? {}, paramId)).toBe(false);
        }
        // And the one that stayed behind is exempt rather than silently dropped:
        // a pair with neither a binding nor a row lands in `uncovered` above, so
        // this pins which side of the split it is on.
        expect(Object.keys(PARAMETER_LEVEL_OFFLINE_AUTOMATION_EXEMPTIONS.fermenter ?? {}).sort()).toEqual([
            'activeLayer',
        ]);
    });

    it('binds Proof output_gain through its scheduled segment path', () => {
        const census = walkNativeDspCensus();
        expect(census.perDevice.get('proof')).toEqual({ covered: 1, exempt: 2, deviceLevel: false });
        expect(census.coveredPairs).toContain('proof:output_gain');
        expect(Object.keys(PARAMETER_LEVEL_OFFLINE_AUTOMATION_EXEMPTIONS.proof ?? {}).sort()).toEqual([
            'input_gain',
            'lim_ceiling',
        ]);
        expect(DEVICE_LEVEL_OFFLINE_AUTOMATION_EXEMPTIONS.proof).toBeUndefined();
    });

    it('covers Crust Sat Mix while retaining individual reasons for its other automatable parameters', () => {
        const census = walkNativeDspCensus();
        expect(census.perDevice.get('crust')).toEqual({ covered: 1, exempt: 13, deviceLevel: false });
        expect(census.coveredPairs.filter((pair) => pair.startsWith('crust:'))).toEqual(['crust:satMix']);
        expect(DEVICE_LEVEL_OFFLINE_AUTOMATION_EXEMPTIONS.crust).toBeUndefined();
        expect(Object.keys(PARAMETER_LEVEL_OFFLINE_AUTOMATION_EXEMPTIONS.crust ?? {}).sort()).toEqual([
            'attack',
            'attackAuto',
            'ceiling',
            'channelLinkRelease',
            'channelLinkTransient',
            'deltaListen',
            'gain',
            'oversampling',
            'release',
            'releaseAuto',
            'satDrive',
            'satEnabled',
            'scHpfFreq',
        ]);
        expect(isCrustOfflineParameter('satMix')).toBe(true);
        expect(isCrustOfflineParameter('gain')).toBe(false);
        expect(isCrustOfflineParameter('unknown')).toBe(false);
    });

    it('excludes Crust latency controls while keeping Gain in the automation population', () => {
        const crust = getBuiltinPlugins().find((plugin) => plugin.id === 'crust');
        expect(crust?.parameters.find((parameter) => parameter.id === 'truePeak')?.automatable).toBe(false);
        expect(crust?.parameters.find((parameter) => parameter.id === 'lookahead')?.automatable).toBe(false);
        expect(crust?.parameters.find((parameter) => parameter.id === 'gain')?.automatable).toBe(true);
    });

    it('excludes Gluten Lookahead while keeping Makeup in the automation population', () => {
        const gluten = getBuiltinPlugins().find((plugin) => plugin.id === 'gluten');
        expect(gluten?.parameters.find((parameter) => parameter.id === 'lookahead')?.automatable).toBe(false);
        expect(gluten?.parameters.find((parameter) => parameter.id === 'makeup')?.automatable).toBe(true);
    });
    it('excludes Bacteria latency controls while retaining slope', () => {
        const bacteria = getBuiltinPlugins().find((plugin) => plugin.id === 'bacteria');
        for (const id of ['crossoverMode', 'bandCount', 'globalRouting']) {
            expect(bacteria?.parameters.find((parameter) => parameter.id === id)?.automatable).toBe(false);
        }
        expect(bacteria?.parameters.find((parameter) => parameter.id === 'crossoverSlope')?.automatable).toBe(true);
    });

    it('excludes only Grinder Channel and Engine Mode from the offline automation population', () => {
        const grinder = getBuiltinPlugins().find((plugin) => plugin.id === 'grinder');
        if (!grinder) {
            throw new Error('Expected Grinder in the native DSP descriptor registry');
        }

        const unavailableParameters = grinder.parameters.filter((parameter) => !parameter.automatable);
        const unavailableParameterIds = unavailableParameters.map((parameter) => parameter.id).sort();
        expect(unavailableParameterIds).toEqual(['channel', 'engineMode']);
        expect(grinder.parameters.find((parameter) => parameter.id === 'gain')?.automatable).toBe(true);
        expect(DEVICE_LEVEL_OFFLINE_AUTOMATION_EXEMPTIONS.grinder).toBeUndefined();
        expect(PARAMETER_LEVEL_OFFLINE_AUTOMATION_EXEMPTIONS.grinder).toBeDefined();
    });

    it('binds Grinder’s 11 contract AudioParams and pins the 28 residual message-port ids', () => {
        const census = walkNativeDspCensus();
        expect(census.perDevice.get('grinder')).toEqual({ covered: 11, exempt: 28, deviceLevel: false });

        const grinderCoveredPairs = census.coveredPairs.filter((pair) => pair.startsWith('grinder:'));
        const covered = grinderCoveredPairs.map((pair) => pair.slice('grinder:'.length));
        covered.sort();
        expect(covered).toEqual([
            'bass',
            'gain',
            'inputGain',
            'master',
            'mid',
            'negFeedback',
            'outputGain',
            'presence',
            'resonance',
            'transformerDrive',
            'treble',
        ]);

        const residual = Object.keys(PARAMETER_LEVEL_OFFLINE_AUTOMATION_EXEMPTIONS.grinder ?? {}).sort();
        expect(residual).toEqual([
            'backEmf',
            'bright',
            'cabDamping',
            'cabResonanceFreq',
            'cabResonanceQ',
            'cleanBlend',
            'coneBreakup',
            'couplingCapCharge',
            'fat',
            'gateAttack',
            'gateRelease',
            'gateThreshold',
            'gridConduction',
            'inputImpedance',
            'limiterThreshold',
            'micBlend',
            'millerCapacitance',
            'neuralCpuBudget',
            'neuralMix',
            'outputMix',
            'powerAmpBias',
            'roomAmount',
            'sagAmount',
            'sagRecovery',
            'transformerHysteresis',
            'transformerLfSaturation',
            'tubeAge',
            'tubeBias',
        ]);
        for (const id of covered) {
            expect(isGrinderAudioParam(id)).toBe(true);
            expect(census.coveredPairs).toContain(`grinder:${id}`);
        }
        for (const id of residual) {
            expect(isGrinderAudioParam(id)).toBe(false);
            expect(PARAMETER_LEVEL_OFFLINE_AUTOMATION_EXEMPTIONS.grinder?.[id]).toContain('AudioParam contract');
        }
    });

    it('covers all 23 Dutch Oven automatable parameters without an exemption', () => {
        const census = walkNativeDspCensus();
        expect(census.perDevice.get('dutch-oven')).toEqual({ covered: 23, exempt: 0, deviceLevel: false });
    });

    it('covers both Transient Shaper gains through the node’s actual scheduling predicate', () => {
        const census = walkNativeDspCensus();
        expect(census.perDevice.get('transient-shaper')).toEqual({ covered: 2, exempt: 0, deviceLevel: false });
        expect(census.coveredPairs).toEqual(
            expect.arrayContaining(['transient-shaper:attackGain', 'transient-shaper:sustainGain'])
        );
        expect(isTransientShaperParameter('_resetEpoch')).toBe(false);
        expect(isTransientShaperParameter('unknown')).toBe(false);
    });

    it('resolves every Faust family’s automatable params through its AudioParam map', () => {
        let coveredFamilies = 0;
        let coveredParams = 0;

        for (const descriptor of getBuiltinPlugins()) {
            // Faust module ids carry the `faust-` prefix; isFaustModule keys off a
            // runtime compile registry, so classify structurally from the registry.
            if (!descriptor.id.startsWith('faust-')) {
                continue;
            }
            const automatableParamIds = descriptor.parameters
                .filter((param) => param.automatable)
                .map((param) => param.id);
            if (automatableParamIds.length === 0) {
                continue;
            }

            // A Faust worklet exposes each param as an AudioParam keyed by its full
            // address; the strategy's bare-name cache maps the lane parameterId to it.
            const params = new Map(
                automatableParamIds.map((paramId) => [`/${descriptor.id}/${paramId}`, makeAudioParamStub()] as const)
            );
            const faustNode = {
                setParamValue: vi.fn(),
                parameters: params,
            } as unknown as ConstructorParameters<typeof FaustDeviceStrategy>[1];
            const strategy = new FaustDeviceStrategy(
                { inputNode: {} as AudioNode, outputNode: {} as AudioNode, nodes: [faustNode] },
                faustNode,
                false,
                48_000
            );
            coveredFamilies += 1;

            for (const parameterId of automatableParamIds) {
                const binding = strategy.resolveOfflineAutomation(parameterId);
                expect(binding?.kind).toBe('audioParam');
                expect(binding?.kind === 'audioParam' && binding.targets[0]?.audioParam).toBe(
                    params.get(`/${descriptor.id}/${parameterId}`)
                );
                coveredParams += 1;
            }
            // A param the Faust node does not expose stays null.
            expect(strategy.resolveOfflineAutomation('__absent__')).toBeNull();
        }

        expect(coveredFamilies).toBeGreaterThan(0);
        expect(coveredParams).toBeGreaterThan(0);
    });
});
