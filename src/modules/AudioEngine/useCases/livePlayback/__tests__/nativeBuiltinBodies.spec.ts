/**
 * The renderer's mirror of the built-in bodies `daw-engine` builds (#3893).
 *
 * Two facts are under test and both are mirrors of something on the Rust side,
 * which is exactly why they need pinning here: what the engine will build a
 * body for, and what one record of a body's parameters may say. A mirror that
 * drifts is not caught by either side alone — the engine refuses a batch it
 * finds unrepresentable, and the renderer never learns it promised one.
 *
 * The registry is pure, so nothing is mocked. The Fermenter vocabulary is the
 * module's own, read through its published translation rather than restated.
 * The Knead vocabulary is welded the same way, below, against the Rust arms
 * themselves rather than against a hand-copied list that could drift from
 * them without either side noticing.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { getPluginById } from '#/modules/Arrangement/useCases';
import { FERMENTER_PARAMS, getFermenterFactoryPresets } from '#/modules/Fermenter/useCases';
import {
    grinderNeuralLibraryStore,
    DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
    readGrinderNeuralModelContent,
} from '#/modules/Grinder/stores';
import { getLevainEngineParameterName, projectLevainDeviceStateToNativePatch } from '#/modules/Levain/useCases';

import { setAudioDeviceRuntimeSink } from '../../../engine/audioDeviceRuntimeSink';
import { MAX_IMMEDIATE_DEVICE_PARAMETERS } from '../../../models/AudioGraphBackend';
import { CRUST_DSP_PARAM_NAMES } from '../../../models/CrustDspParamNames';
import { GLUTEN_DSP_PARAM_NAMES } from '../../../models/GlutenDspParamNames';
import { GRAND_BOULE_DSP_PARAM_NAMES } from '../../../models/GrandBouleDspParamNames';
import { TOASTER_KIT_PARAM_NAMES } from '../../../models/ToasterKitParamNames';
import { isLatencyCompensatedByEngine } from '../isLatencyCompensatedByEngine';
import { BUILTIN_PARAM_NAME_SHAPE, nativeBuiltinBody, type NativeBuiltinBody } from '../nativeBuiltinBodies';

registerDeviceEnginePorts();

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '../../../../../../../');

/** Strip line and block comments so brace matching does not see prose. */
function stripComments(source: string): string {
    return source.replaceAll(/\/\*[\S\s]*?\*\//g, ' ').replaceAll(/\/\/[^\n]*/g, ' ');
}

/**
 * The braced block starting at `openIndex`, skipping string literals so a
 * quoted brace inside the block cannot close it early.
 */
function readBalancedBlock(source: string, openIndex: number): string {
    let depth = 0;
    let inString = false;
    let quote = '';
    for (let index = openIndex; index < source.length; index++) {
        const char = source[index]!;
        if (inString) {
            if (char === '\\') {
                index++;
                continue;
            }
            if (char === quote) {
                inString = false;
            }
            continue;
        }
        if (char === '"' || char === "'") {
            inString = true;
            quote = char;
            continue;
        }
        if (char === '{') {
            depth++;
            continue;
        }
        if (char === '}') {
            depth--;
            if (depth === 0) {
                return source.slice(openIndex, index + 1);
            }
        }
    }
    return source.slice(openIndex);
}

/**
 * Every string-literal match arm inside `DeviceParam::from_name`
 * (`crates/daw-engine/src/timeline.rs`) — the closed set of names Knead's
 * body resolves. Read from the Rust source itself rather than restated, so a
 * new or removed arm on the Rust side moves this set without an edit here.
 */
function readKneadEngineArmsFromRust(): readonly string[] {
    const source = stripComments(
        readFileSync(resolve(REPO_ROOT, 'crates/daw-engine/src/timeline/automation.rs'), 'utf8')
    );
    const signature = /\bfn\s+from_name\s*\(/;
    const signatureMatch = signature.exec(source);
    if (signatureMatch === null) {
        throw new Error("could not find 'fn from_name' in crates/daw-engine/src/timeline/automation.rs");
    }
    const openIndex = source.indexOf('{', signatureMatch.index + signatureMatch[0].length);
    const body = readBalancedBlock(source, openIndex).replaceAll(/\s+/g, ' ');
    const arm = /"([\w-]+)"(?=(?: \| "[\w-]+")* =>)/g;
    return [...body.matchAll(arm)].map((match) => match[1]!);
}

/**
 * Every string-literal match arm inside `ScoringEngine::set_param`
 * (`crates/scoring/src/lib.rs`) — the closed set of names the Tuner's body
 * resolves. Read from the Rust source for the same reason Knead's set is: the
 * Tuner's descriptor declares no parameters either, so this table is the only
 * thing standing between a lane and any id it can spell, and a hand-copied
 * list would drift from the engine without either side noticing.
 *
 * Anchored on the `impl ScoringEngine` block rather than on the first
 * `fn set_param` in the file: `ScoringInstance` — the worklet's binding —
 * declares one too, which merely forwards to this one.
 */
function readScoringEngineArmsFromRust(): readonly string[] {
    const source = stripComments(readFileSync(resolve(REPO_ROOT, 'crates/scoring/src/lib.rs'), 'utf8'));
    const implIndex = source.search(/\bimpl\s+ScoringEngine\b/);
    if (implIndex < 0) {
        throw new Error("could not find 'impl ScoringEngine' in crates/scoring/src/lib.rs");
    }
    const signature = /\bfn\s+set_param\s*\(/g;
    signature.lastIndex = implIndex;
    const signatureMatch = signature.exec(source);
    if (signatureMatch === null) {
        throw new Error("could not find 'fn set_param' in impl ScoringEngine");
    }
    const openIndex = source.indexOf('{', signatureMatch.index + signatureMatch[0].length);
    const body = readBalancedBlock(source, openIndex).replaceAll(/\s+/g, ' ');
    const arm = /"([\w-]+)"(?=(?: \| "[\w-]+")* =>)/g;
    return [...body.matchAll(arm)].map((match) => match[1]!);
}

/**
 * The two names `ScoringBody` refuses at both its doors
 * (`SCORING_NATIVE_REFUSED`, `crates/daw-engine/src/scheduler/devices/scoring.rs`), read from
 * the Rust source for the same reason the arms are: the renderer's set is the
 * arms *less* these, and a name added to or removed from the refusal has to
 * move this side without an edit here.
 */
function readScoringNativeRefusedFromRust(): readonly string[] {
    const source = stripComments(
        readFileSync(resolve(REPO_ROOT, 'crates/daw-engine/src/scheduler/devices/scoring.rs'), 'utf8')
    );
    const declaration = /\bconst\s+SCORING_NATIVE_REFUSED\s*:[^=]*=\s*&\[([^\]]*)]/.exec(source);
    if (declaration === null) {
        throw new Error(
            "could not find 'const SCORING_NATIVE_REFUSED' in crates/daw-engine/src/scheduler/devices/scoring.rs"
        );
    }
    return [...declaration[1]!.matchAll(/"([\w-]+)"/g)].map((match) => match[1]!);
}

/**
 * The string literals of `SCORING_ENGINE_PARAM_NAMES` in
 * `nativeBuiltinBodies.ts`, read from the module's own source.
 *
 * The registry's two Tuner closures ask the set `has`, so they answer for the
 * names a test thinks to probe and say nothing about the ones it does not: an
 * extra literal in the initializer is invisible to any assertion written over
 * a sample. Reading the initializer is what turns "exactly these names" into a
 * claim about the whole set rather than about the probes.
 */
function readScoringRendererNamesFromTs(): readonly string[] {
    const source = stripComments(
        readFileSync(resolve(REPO_ROOT, 'src/modules/AudioEngine/useCases/livePlayback/nativeBuiltinBodies.ts'), 'utf8')
    );
    const declaration = /\bSCORING_ENGINE_PARAM_NAMES\b[^=]*=\s*new Set\(\[([^\]]*)]/.exec(source);
    if (declaration === null) {
        throw new Error("could not find 'SCORING_ENGINE_PARAM_NAMES' initializer in nativeBuiltinBodies.ts");
    }
    return [...declaration[1]!.matchAll(/'([\w-]+)'/g)].map((match) => match[1]!);
}

/** The registry entry under test, with the `null` case already refused. */
function bodyOf(deviceType: string): NativeBuiltinBody {
    const body = nativeBuiltinBody(deviceType);
    if (!body) {
        throw new Error(`no native built-in body for '${deviceType}'`);
    }
    return body;
}

/** `FermenterPatch['macros']` (`#/modules/Fermenter/models`) is an 8-slot tuple. */
const FERMENTER_MACRO_COUNT = 8;

describe('nativeBuiltinBody', () => {
    it('answers for every type the engine registers, and for nothing else', () => {
        expect(nativeBuiltinBody('knead')).not.toBeNull();
        expect(nativeBuiltinBody('fermenter')).not.toBeNull();
        expect(nativeBuiltinBody('grand-boule')).not.toBeNull();
        expect(nativeBuiltinBody('gluten')).not.toBeNull();
        expect(nativeBuiltinBody('crust')).not.toBeNull();
        expect(nativeBuiltinBody('grinder')).not.toBeNull();
        expect(nativeBuiltinBody('bacteria')).not.toBeNull();
        expect(nativeBuiltinBody('proof')).not.toBeNull();
        expect(nativeBuiltinBody('dutch-oven')).not.toBeNull();
        expect(nativeBuiltinBody('toaster')).not.toBeNull();
        expect(nativeBuiltinBody('levain')).not.toBeNull();
        expect(nativeBuiltinBody('native-scoring')).not.toBeNull();
        expect(nativeBuiltinBody('builtin-eq')).not.toBeNull();
        expect(nativeBuiltinBody('builtin-filter')).not.toBeNull();
        expect(nativeBuiltinBody('builtin-autopan')).not.toBeNull();
        expect(nativeBuiltinBody('builtin-tremolo')).not.toBeNull();
        expect(nativeBuiltinBody('builtin-flanger')).toBeNull();
        expect(nativeBuiltinBody('external-plugin')).toBeNull();
    });

    it.each([
        ['builtin-tremolo', 'trem'],
        ['builtin-autopan', 'autopan'],
    ])('projects every %s parameter and addresses its live write', (deviceType, prefix) => {
        const body = bodyOf(deviceType);
        const parameters = new Map([
            [`${prefix}-rate`, 'rate_hz'],
            [`${prefix}-depth`, 'depth'],
            [`${prefix}-shape`, 'shape'],
        ]);
        expect(getPluginById(deviceType)?.parameters.map((parameter) => parameter.id)).toEqual([...parameters.keys()]);
        for (const [parameterId, wireName] of parameters) {
            expect(body.addressesParameter(parameterId)).toBe(true);
            expect(body.parameterName(parameterId)).toBe(wireName);
        }
        expect(
            body.projectPatch({
                [`${prefix}-rate`]: 3.5,
                [`${prefix}-depth`]: 0.25,
                [`${prefix}-shape`]: 1,
                unrelated: 17,
            })
        ).toEqual({ rate_hz: 3.5, depth: 0.25, shape: 1 });
        expect(body.addressesParameter('unrelated')).toBe(false);
    });

    // The mapper case-folds a device type before resolving it, because the same
    // body is spelled as a display name as often as a key on the web side.
    it('resolves a type spelled as a display name, the way the mapper folds it', () => {
        expect(nativeBuiltinBody('Fermenter')).toBe(nativeBuiltinBody('fermenter'));
        expect(nativeBuiltinBody('Bacteria')).toBe(nativeBuiltinBody('bacteria'));
        expect(nativeBuiltinBody('Dutch-Oven')).toBe(nativeBuiltinBody('dutch-oven'));
    });

    it.each([
        {
            deviceType: 'builtin-delay',
            controls: [
                { key: 'delay-time', wire: 'time_ms', value: 100.5 },
                { key: 'delay-feedback', wire: 'feedback', value: 0.3 },
                { key: 'delay-lowcut', wire: 'lowcut_hz', value: 124 },
                { key: 'delay-highcut', wire: 'highcut_hz', value: 11_000 },
                { key: 'delay-mix', wire: 'mix', value: 0.75 },
            ],
        },
        {
            deviceType: 'builtin-bitcrusher',
            controls: [
                { key: 'crush-bits', wire: 'bits', value: 7 },
                { key: 'crush-rate', wire: 'rate', value: 2.5 },
                { key: 'crush-mix', wire: 'mix', value: 0.6 },
            ],
        },
    ])('projects and addresses every $deviceType control', ({ deviceType, controls }) => {
        const body = bodyOf(deviceType);
        const descriptorKeys = getPluginById(deviceType)?.parameters.map((parameter) => parameter.id);
        expect(descriptorKeys).toEqual(controls.map(({ key }) => key));
        for (const { key, wire } of controls) {
            expect(body.addressesParameter(key)).toBe(true);
            expect(body.parameterName(key)).toBe(wire);
        }
        const patch = Object.fromEntries(controls.map(({ key, value }) => [key, value]));
        expect(body.projectPatch({ ...patch, unrelated: 17 })).toEqual(
            Object.fromEntries(controls.map(({ wire, value }) => [wire, value]))
        );
        expect(body.addressesParameter('unrelated')).toBe(false);
        expect(body.latencyCompensatedByEngine).toBe(false);
    });

    // Mirrors `BuiltinEffectType::sounds_notes`, which is what decides whether
    // the engine gives the body a note store.
    it('states which bodies sound notes', () => {
        expect(bodyOf('fermenter').soundsNotes).toBe(true);
        expect(bodyOf('grand-boule').soundsNotes).toBe(true);
        expect(bodyOf('knead').soundsNotes).toBe(false);
        expect(bodyOf('gluten').soundsNotes).toBe(false);
        expect(bodyOf('crust').soundsNotes).toBe(false);
        expect(bodyOf('grinder').soundsNotes).toBe(false);
        expect(bodyOf('bacteria').soundsNotes).toBe(false);
        expect(bodyOf('proof').soundsNotes).toBe(false);
        expect(bodyOf('dutch-oven').soundsNotes).toBe(false);
        expect(bodyOf('toaster').soundsNotes).toBe(true);
        expect(bodyOf('levain').soundsNotes).toBe(true);
        // A tuner listens: it hands the block on and turns what it heard into
        // a reading, so it sounds nothing of its own.
        expect(bodyOf('native-scoring').soundsNotes).toBe(false);
    });

    // What `projectLiveMidiProgramme` reads before it writes a clip's release.
    // Toaster is the exception the web carrier already makes
    // (`scheduleTrackClips.ts` withholds the release for it), because a pad
    // decays on its own envelope and a release chokes it. Every other entry
    // answers `true`: a keyboard body's clip note holds its key, and a body
    // that sounds no notes never receives a clip release to withhold.
    it('states which bodies take a clip note’s release', () => {
        expect(bodyOf('toaster').takesClipNoteReleases).toBe(false);
        expect(bodyOf('grand-boule').takesClipNoteReleases).toBe(true);
        expect(bodyOf('fermenter').takesClipNoteReleases).toBe(true);
        expect(bodyOf('knead').takesClipNoteReleases).toBe(true);
        expect(bodyOf('gluten').takesClipNoteReleases).toBe(true);
        expect(bodyOf('crust').takesClipNoteReleases).toBe(true);
        expect(bodyOf('grinder').takesClipNoteReleases).toBe(true);
        expect(bodyOf('bacteria').takesClipNoteReleases).toBe(true);
        expect(bodyOf('proof').takesClipNoteReleases).toBe(true);
        expect(bodyOf('dutch-oven').takesClipNoteReleases).toBe(true);
        // A sampled orchestral note holds its key, and its release is what
        // triggers the bank's release zones.
        expect(bodyOf('levain').takesClipNoteReleases).toBe(true);
        expect(bodyOf('native-scoring').takesClipNoteReleases).toBe(true);
    });

    // Mirrors `PluginCore::declared_latency_frames`, which is what decides
    // whether the mapper publishes a latency for the body at registration.
    // Every entry answers, because a body that declares a figure and is left
    // counted on this side too is compensated twice.
    it('states which bodies the engine compensates for itself', () => {
        expect(bodyOf('bacteria').latencyCompensatedByEngine).toBe(true);
        expect(bodyOf('proof').latencyCompensatedByEngine).toBe(true);
        expect(bodyOf('dutch-oven').latencyCompensatedByEngine).toBe(true);
        expect(bodyOf('knead').latencyCompensatedByEngine).toBe(false);
        expect(bodyOf('fermenter').latencyCompensatedByEngine).toBe(false);
        expect(bodyOf('grand-boule').latencyCompensatedByEngine).toBe(false);
        expect(bodyOf('gluten').latencyCompensatedByEngine).toBe(false);
        expect(bodyOf('crust').latencyCompensatedByEngine).toBe(false);
        expect(bodyOf('grinder').latencyCompensatedByEngine).toBe(false);
        expect(bodyOf('toaster').latencyCompensatedByEngine).toBe(false);
        expect(bodyOf('levain').latencyCompensatedByEngine).toBe(false);
        // A pass-through analyser declares no figure, so nothing is held for
        // it on either side.
        expect(bodyOf('native-scoring').latencyCompensatedByEngine).toBe(false);
    });

    // A device type with no native body is nothing the engine could be
    // compensating, and the predicate is read on project device types — which
    // include `external-plugin` and every Web Audio-only built-in.
    it('answers the compensation question for a type with no native body', () => {
        expect(isLatencyCompensatedByEngine('bacteria')).toBe(true);
        expect(isLatencyCompensatedByEngine('Bacteria')).toBe(true);
        expect(isLatencyCompensatedByEngine('external-plugin')).toBe(false);
        expect(isLatencyCompensatedByEngine('builtin-eq')).toBe(false);
    });
});

// Pins the carrier's own byte boundary, not any one body's vocabulary:
// `BUILTIN_PARAM_NAME_CAPACITY` (`crates/daw-engine/src/timeline.rs`) is 40
// because Levain's longest name, `legato_portamento_velocity_threshold`, is
// 36 bytes — a narrower carrier would drop it from a projected patch before
// the wire.
describe('BUILTIN_PARAM_NAME_SHAPE', () => {
    it('admits Levain’s longest name and the carrier’s full 40-byte capacity, and refuses one byte more', () => {
        expect(BUILTIN_PARAM_NAME_SHAPE.test('legato_portamento_velocity_threshold')).toBe(true);
        expect(BUILTIN_PARAM_NAME_SHAPE.test('a'.repeat(40))).toBe(true);
        expect(BUILTIN_PARAM_NAME_SHAPE.test('a'.repeat(41))).toBe(false);
    });
});

describe('the fermenter body', () => {
    it('expands the macro slots the patch carries as an array into one name each', () => {
        expect(bodyOf('fermenter').projectPatch({ macros: [0.5, 0.25] })).toEqual({ macro0: 0.5, macro1: 0.25 });
    });

    // The wire narrows every value to an `f32`, so anything that is not a
    // number is a key the engine could only refuse.
    it('drops an entry the wire has no number to send', () => {
        expect(bodyOf('fermenter').projectPatch({ oscEngine: 2, name: 'Lead' })).toEqual({ engine: 2 });
    });

    // A full patch is one gesture and travels as one record, so the whole
    // vocabulary a panel can author has to fit inside one record's ceiling.
    it('spells the whole authored vocabulary inside one record', () => {
        const names = FERMENTER_PARAMS.map((param) => bodyOf('fermenter').parameterName(param.id));

        expect(new Set(names).size).toBeLessThanOrEqual(MAX_IMMEDIATE_DEVICE_PARAMETERS);
    });

    // Every id the projection can emit, not only the authored ones: a patch's
    // `macros` array expands into `macro0`..`macro7` too (FermenterPatch's
    // macro tuple is 8 slots wide), and those names travel the same wire.
    it('spells every id the projection can emit as a name the engine can parse', () => {
        const macroIds = Array.from({ length: FERMENTER_MACRO_COUNT }, (_, index) => `macro${index}`);
        for (const paramId of [...FERMENTER_PARAMS.map((param) => param.id), ...macroIds]) {
            expect(bodyOf('fermenter').parameterName(paramId)).toMatch(BUILTIN_PARAM_NAME_SHAPE);
        }
    });

    // The factory presets are the largest patches the product ships, so they
    // are the evidence that the ceiling holds against real material rather
    // than against a vocabulary nobody loads whole.
    it('projects every factory preset into one record the engine will take', () => {
        const devices = getFermenterFactoryPresets().flatMap((preset) => preset.devices);

        expect(devices.length).toBeGreaterThan(0);
        for (const device of devices) {
            const projected = bodyOf('fermenter').projectPatch(device.parameterValues);
            expect(Object.keys(projected).length).toBeLessThanOrEqual(MAX_IMMEDIATE_DEVICE_PARAMETERS);
        }
    });

    // Every authored id resolves; a macro slot does not, because project truth
    // stores the eight slots as one `macros` array rather than as individually
    // keyed `parameterValues` entries, so no lane parameter id ever spells one.
    it('resolves every authored id, and refuses a macro slot or an unknown id', () => {
        for (const param of FERMENTER_PARAMS) {
            expect(bodyOf('fermenter').addressesParameter(param.id)).toBe(true);
        }
        expect(bodyOf('fermenter').addressesParameter('macro0')).toBe(false);
        expect(bodyOf('fermenter').addressesParameter('bogus')).toBe(false);
    });
});

/**
 * Grand Boule's vocabulary is welded in a chain rather than restated here.
 * `descriptorEngineParamWeld.spec.ts` holds every `GRAND_BOULE_DESCRIPTOR`
 * parameter id to an entry in the worklet's `PARAM_MAP`;
 * `models/__tests__/grandBouleDspParamNames.spec.ts` holds
 * `GRAND_BOULE_DSP_PARAM_NAMES` equal to that map. What is left for this file is
 * the last link: that the registry entry actually answers through that table,
 * rather than through identity or a private copy of it.
 */
describe('the grand boule body', () => {
    it('spells a project id in the instrument vocabulary the engine matches on', () => {
        expect(bodyOf('grand-boule').parameterName('masterGain')).toBe('master_gain');
        expect(bodyOf('grand-boule').projectPatch({ masterGain: 0.2, lidPosition: 1 })).toEqual({
            master_gain: 0.2,
            lid_position: 1,
        });
    });

    // Project truth's `parameterValues` is an open record — a preset name, a
    // morph state, whatever a panel has persisted there — and a key the engine
    // cannot parse fails the whole chain mapping, not just its own write.
    it('drops an entry the instrument does not address or the wire cannot send', () => {
        expect(
            bodyOf('grand-boule').projectPatch({ masterGain: 0.2, presetName: 'Concert', morphEnabled: true })
        ).toEqual({ master_gain: 0.2 });
    });

    it('spells every id in the table as a name the engine parameter carrier admits', () => {
        const paramIds = Object.keys(GRAND_BOULE_DSP_PARAM_NAMES);

        expect(paramIds.length).toBeGreaterThan(0);
        for (const paramId of paramIds) {
            expect(bodyOf('grand-boule').parameterName(paramId)).toBe(GRAND_BOULE_DSP_PARAM_NAMES[paramId]);
            expect(bodyOf('grand-boule').parameterName(paramId)).toMatch(BUILTIN_PARAM_NAME_SHAPE);
        }
        expect(new Set(paramIds).size).toBeLessThanOrEqual(MAX_IMMEDIATE_DEVICE_PARAMETERS);
    });

    // The instrument is addressed in camelCase and answers in snake_case, so the
    // engine's own spelling of a parameter is not a project id and must not
    // resolve — admitting it would let a lane author a name the body then hands
    // through unchanged, bypassing the table this whole chain is welded to.
    it('resolves every id in the table, and refuses the engine spelling or an unknown id', () => {
        for (const paramId of Object.keys(GRAND_BOULE_DSP_PARAM_NAMES)) {
            expect(bodyOf('grand-boule').addressesParameter(paramId)).toBe(true);
        }
        expect(bodyOf('grand-boule').addressesParameter('master_gain')).toBe(false);
        expect(bodyOf('grand-boule').addressesParameter('filterCutoff')).toBe(false);
        expect(bodyOf('grand-boule').addressesParameter('bogus')).toBe(false);
    });
});

/**
 * Gluten's vocabulary is welded in a chain, the way Grand Boule's is.
 * `descriptorEngineParamWeld.spec.ts` holds every `GLUTEN_DESCRIPTOR` parameter
 * id to an entry in `GLUTEN_DSP_PARAM_NAMES`, and
 * `models/__tests__/glutenDspParamNames.spec.ts` holds that table to the shape
 * the engine's parameter carrier admits. What is left for this file is the last
 * link: that the registry entry actually answers through that table, rather
 * than through identity or a private copy of it.
 */
describe('the gluten body', () => {
    it('spells a project id in the engine vocabulary the compressor matches on', () => {
        expect(bodyOf('gluten').parameterName('autoMakeup')).toBe('auto_makeup');
        expect(bodyOf('gluten').projectPatch({ autoMakeup: 1, scHpfFreq: 80 })).toEqual({
            auto_makeup: 1,
            sc_hpf_freq: 80,
        });
    });

    // Project truth's `parameterValues` is an open record — a preset name, a
    // panel's own view state, whatever has been persisted there — and a key the
    // engine cannot parse fails the whole chain mapping, not just its own write.
    it('drops an entry the table does not address or the wire cannot send', () => {
        expect(bodyOf('gluten').projectPatch({ mix: 0.5, presetName: 'Glue', sidechainVisible: true })).toEqual({
            mix: 0.5,
        });
    });

    // The compressor is addressed in camelCase and answers in snake_case, so
    // the engine's own spelling of a parameter is not a project id and must not
    // resolve — admitting it would let a lane author a name the body then hands
    // through unchanged, bypassing the table this whole chain is welded to.
    it('resolves every id in the table, and refuses the engine spelling or an unknown id', () => {
        const paramIds = Object.keys(GLUTEN_DSP_PARAM_NAMES);

        expect(paramIds.length).toBeGreaterThan(0);
        for (const paramId of paramIds) {
            expect(bodyOf('gluten').addressesParameter(paramId)).toBe(true);
            expect(bodyOf('gluten').parameterName(paramId)).toBe(GLUTEN_DSP_PARAM_NAMES[paramId]);
            expect(bodyOf('gluten').parameterName(paramId)).toMatch(BUILTIN_PARAM_NAME_SHAPE);
        }
        expect(bodyOf('gluten').addressesParameter('auto_makeup')).toBe(false);
        expect(bodyOf('gluten').addressesParameter('bogus')).toBe(false);
    });
});

/**
 * Crust's vocabulary is welded in the same chain Gluten's is.
 * `descriptorEngineParamWeld.spec.ts` holds every `CRUST_DESCRIPTOR` parameter
 * id to an entry in `CRUST_DSP_PARAM_NAMES`, and
 * `models/__tests__/crustDspParamNames.spec.ts` holds that table to the shape
 * the engine's parameter carrier admits. What is left for this file is the last
 * link: that the registry entry actually answers through that table, rather
 * than through identity or a private copy of it.
 */
describe('the crust body', () => {
    it('spells a project id in the engine vocabulary the limiter matches on', () => {
        expect(bodyOf('crust').parameterName('attackAuto')).toBe('attack_auto');
        expect(bodyOf('crust').projectPatch({ attackAuto: 1, scHpfFreq: 80 })).toEqual({
            attack_auto: 1,
            sc_hpf_freq: 80,
        });
    });

    // Project truth's `parameterValues` is an open record — a preset name, a
    // panel's own view state, whatever has been persisted there — and a key the
    // engine cannot parse fails the whole chain mapping, not just its own write.
    it('drops an entry the table does not address or the wire cannot send', () => {
        expect(bodyOf('crust').projectPatch({ ceiling: -0.3, presetName: 'Master', meterVisible: true })).toEqual({
            ceiling: -0.3,
        });
    });

    // The limiter is addressed in camelCase and answers in snake_case, so the
    // engine's own spelling of a parameter is not a project id and must not
    // resolve — admitting it would let a lane author a name the body then hands
    // through unchanged, bypassing the table this whole chain is welded to.
    it('resolves every id in the table, and refuses the engine spelling or an unknown id', () => {
        const paramIds = Object.keys(CRUST_DSP_PARAM_NAMES);

        expect(paramIds.length).toBeGreaterThan(0);
        for (const paramId of paramIds) {
            expect(bodyOf('crust').addressesParameter(paramId)).toBe(true);
            expect(bodyOf('crust').parameterName(paramId)).toBe(CRUST_DSP_PARAM_NAMES[paramId]);
            expect(bodyOf('crust').parameterName(paramId)).toMatch(BUILTIN_PARAM_NAME_SHAPE);
        }
        expect(bodyOf('crust').addressesParameter('attack_auto')).toBe(false);
        expect(bodyOf('crust').addressesParameter('bogus')).toBe(false);
    });
});

/**
 * Grinder carries no translation table: its engine spells its own parameters
 * in camelCase (`crates/daw-dsp/src/grinder/engine.rs`), and project truth
 * authors the same camelCase ids for them, so a project id already is the
 * engine's own name. What this body resolves is therefore a question of wire
 * shape alone, the same `BUILTIN_PARAM_NAME_SHAPE` every other body's
 * translated output is held to above — never a closed list, because the
 * engine's own vocabulary already reaches past a fixed set into the
 * dynamically named `neuralCustomConvWeight{layer}_{idx}` family
 * (`crates/daw-dsp/src/grinder/neural.rs`).
 */
describe('the grinder body', () => {
    it('keeps the names the project already stores, because the engine answers to those names', () => {
        expect(bodyOf('grinder').parameterName('inputGain')).toBe('inputGain');
        expect(bodyOf('grinder').projectPatch({ inputGain: 3, gain: 8 })).toEqual({
            inputGain: 3,
            gain: 8,
        });
    });

    // The wire narrows every value to an `f32`, and shape is the whole of what
    // the carrier refuses by: a non-number has no value to send, and a key a
    // hyphen or a space breaks the shape would refuse the whole batch if it
    // reached the wire, so both are dropped here first.
    it('drops an entry the wire has no number to send, or a key shaped unlike any built-in name', () => {
        expect(
            bodyOf('grinder').projectPatch({
                inputGain: 3,
                presetName: 'Bright Lead',
                'not-a-name': 1,
            })
        ).toEqual({ inputGain: 3 });
    });

    // The engine's own vocabulary reaches past the fixed automatable slots
    // into a dynamically named family the renderer cannot enumerate, so
    // admission is the shape check alone — never a closed list the way the
    // other bodies' translation tables are.
    it('admits a well-shaped id whether it is a fixed slot or a dynamically named one', () => {
        expect(bodyOf('grinder').addressesParameter('inputGain')).toBe(true);
        expect(bodyOf('grinder').addressesParameter('neuralCustomConvWeight3_2')).toBe(true);
    });

    // A key no built-in's vocabulary could ever spell refuses by shape,
    // exactly as `BuiltinParamName::parse` refuses it on the Rust side.
    it('refuses a key shaped unlike any built-in name', () => {
        expect(bodyOf('grinder').addressesParameter('auto-makeup')).toBe(false);
        expect(bodyOf('grinder').addressesParameter('not a name')).toBe(false);
        expect(bodyOf('grinder').addressesParameter('')).toBe(false);
    });

    // Persistence only adds keys and never removes one, so a record that once
    // selected a factory voice can still carry an imported profile's
    // `neuralCustom*` keys beside `neuralModelSlot`. `neuralModelMode` says
    // which source is live, and the projection has to drop the other source's
    // keys rather than forward both — the native engine rewrites every layer
    // and scalar from `neuralModelSlot` whatever order it lands in, so a
    // stale slot next to an imported profile would render the factory voice.
    it("keeps only the imported profile's keys when neuralModelMode selects the imported source", () => {
        expect(
            bodyOf('grinder').projectPatch({
                gain: 5,
                neuralModelSlot: 1,
                neuralCustomTier: 1,
                neuralCustomConvWeight0_0: 0.1,
                neuralModelMode: 1,
            })
        ).toEqual({
            gain: 5,
            neuralCustomTier: 1,
            neuralCustomConvWeight0_0: 0.1,
            neuralModelMode: 1,
        });
    });

    // The mirror case: a built-in voice record with stale `neuralCustom*`
    // keys from a profile that was once imported. Harmless only because the
    // engine happens to apply the slot last — a fixed apply order cannot
    // serve both records, so the projection drops the custom keys instead.
    it('keeps only the built-in slot when neuralModelMode selects the built-in source', () => {
        expect(
            bodyOf('grinder').projectPatch({
                gain: 5,
                neuralModelSlot: 1,
                neuralCustomTier: 1,
                neuralCustomConvWeight0_0: 0.1,
                neuralModelMode: 0,
            })
        ).toEqual({
            gain: 5,
            neuralModelSlot: 1,
            neuralModelMode: 0,
        });
    });

    // A record from before `neuralModelMode` existed has no mode key at all;
    // missing means built-in, the same as an explicit 0.
    it('treats a missing neuralModelMode as the built-in source', () => {
        expect(
            bodyOf('grinder').projectPatch({
                neuralModelSlot: 2,
                neuralCustomInputDrive: 1.2,
            })
        ).toEqual({ neuralModelSlot: 2 });
    });

    // The live `updateDevicePatch` door sends the worklet's structured patch,
    // which has no numeric keys at all, so it still projects to nothing.
    it('still projects a structured patch to nothing', () => {
        expect(
            bodyOf('grinder').projectPatch({
                neuralModelMode: 'imported',
                profile: { inputDrive: 1 },
            })
        ).toEqual({});
    });
});

/**
 * Bacteria's vocabulary is welded by shape rather than by a table, like
 * Grinder's above: project truth authors the engine's own camelCase ids, and
 * the engine's two addressing families — a `band{N}_` prefix aiming a name at
 * one band, and `stepSeqVal_{n}` indexing a sequencer step — live inside the
 * shape rule rather than beside it, so there is no closed list to hold the
 * translation to.
 *
 * What is its own is the refusal: two of the engine's arms allocate, so the
 * native audio-thread door drops those names
 * (`BACTERIA_CONTROL_THREAD_ONLY`,
 * `crates/daw-engine/src/scheduler/devices/effects/bacteria.rs`). This is
 * what `addressesParameter` answers, which is what gates an *automation*
 * write off the native route entirely (`readLiveAutomationWrites.ts`); a
 * panel write does not consult this answer and reaches the native door
 * regardless, where the same refusal drops it on the Rust side instead.
 */
describe('the bacteria body', () => {
    it('carries the creation marker in native project data without advertising a scalar address', () => {
        const saved = { linearCrossoverRevision: 2, mix: 0.5 };
        expect(bodyOf('bacteria').projectPatch(saved)).toEqual(saved);
        expect(bodyOf('bacteria').addressesParameter('linearCrossoverRevision')).toBe(false);
        expect(bodyOf('bacteria').addressesParameter('mix')).toBe(true);
    });

    it('keeps the names the project already stores, because the engine answers to those names', () => {
        expect(bodyOf('bacteria').parameterName('band3_filterCutoff')).toBe('band3_filterCutoff');
        expect(
            bodyOf('bacteria').projectPatch({
                band3_filterCutoff: 1200,
                crossoverFreq2: 800,
                stepSeqVal_31: 0.25,
                macro8: 0.5,
            })
        ).toEqual({
            band3_filterCutoff: 1200,
            crossoverFreq2: 800,
            stepSeqVal_31: 0.25,
            macro8: 0.5,
        });
    });

    it('projects the saved Bacteria band override without a later native broadcast', () => {
        const saved = {
            bitDepth: 16,
            band2_bitDepth: 4,
            band4_bitDepth: 8,
            inputGain: 2,
            band2_inputGain: 10,
            unfamiliarControl: 7,
        };

        expect(bodyOf('bacteria').projectPatch(saved)).toEqual({
            band0_bitDepth: 16,
            band1_bitDepth: 16,
            band2_bitDepth: 4,
            band3_bitDepth: 16,
            band4_bitDepth: 8,
            band5_bitDepth: 16,
            inputGain: 2,
            band2_inputGain: 10,
            unfamiliarControl: 7,
        });
    });

    it('protects the saved active Bacteria crossover from dormant neighbors in native replay', () => {
        const saved = Object.freeze({
            bandCount: 3,
            crossoverFreq2: 4000,
            crossoverFreq3: 2500,
            crossoverFreq4: 3000,
        });

        expect(bodyOf('bacteria').projectPatch(saved)).toEqual({
            bandCount: 3,
            crossoverFreq2: 4000,
            crossoverFreq3: 4000,
            crossoverFreq4: 4000,
        });
        expect(saved.crossoverFreq3).toBe(2500);
    });

    it('leaves non-finite Bacteria values for native wire validation', () => {
        const saved = {
            bitDepth: Number.NaN,
            band0_bitDepth: 16,
            band1_bitDepth: 16,
            band2_bitDepth: 4,
            band3_bitDepth: 16,
            band4_bitDepth: 16,
            band5_bitDepth: 16,
            bandCount: 3,
            crossoverFreq2: 4000,
            crossoverFreq3: Number.NEGATIVE_INFINITY,
        };

        expect(bodyOf('bacteria').projectPatch(saved)).toEqual(saved);
    });

    // The wire narrows every value to an `f32`, and shape is the whole of what
    // the carrier refuses by: a non-number has no value to send, and a key a
    // hyphen or a space breaks the shape would refuse the whole batch if it
    // reached the wire, so both are dropped here first.
    it('drops an entry the wire has no number to send, or a key shaped unlike any built-in name', () => {
        expect(
            bodyOf('bacteria').projectPatch({
                band0_drive: 8,
                presetName: 'Rot',
                'not-a-name': 1,
            })
        ).toEqual({ band0_drive: 8 });
    });

    // The engine's vocabulary reaches past the fixed automatable slots into
    // two dynamically named families the renderer cannot enumerate, so
    // admission is the shape check — with the allocating name taken back out.
    it('admits a well-shaped id, band-prefixed or not', () => {
        expect(bodyOf('bacteria').addressesParameter('band0_convolutionSeparation')).toBe(true);
        expect(bodyOf('bacteria').addressesParameter('stepSeqVal_31')).toBe(true);
        expect(bodyOf('bacteria').addressesParameter('bandCount')).toBe(true);
    });

    // The body choice is carried natively in every spelling: choosing a body
    // allocates nothing in the engine, so a picked or automated body has to
    // reach the native mix instead of waiting for the next rebuild.
    it('admits the body choice, bare or band-prefixed', () => {
        expect(bodyOf('bacteria').addressesParameter('convolutionIr')).toBe(true);
        expect(bodyOf('bacteria').addressesParameter('band5_convolutionIr')).toBe(true);
        expect(bodyOf('bacteria').addressesParameter('band00convolutionIr')).toBe(true);
    });

    // A live single-key write of the allocating name is refused by this gate,
    // because the native door drops it: reporting it as carried would leave the
    // write nowhere at all. Both spellings the engine reaches the stage by are
    // refused — a bare name is broadcast to all six bands, and a `band{N}_`
    // prefix aims it at one.
    it('refuses the name whose engine arm allocates, bare or band-prefixed', () => {
        expect(bodyOf('bacteria').addressesParameter('phaserStages')).toBe(false);
        expect(bodyOf('bacteria').addressesParameter('band0_phaserStages')).toBe(false);
        // Any digit, not only the six bands that exist: the engine strips the
        // prefix first and bounds-checks the band afterwards, and the Rust
        // door reads it the same way.
        expect(bodyOf('bacteria').addressesParameter('band9_phaserStages')).toBe(false);
        // The sixth character is never read by the engine, only skipped, so a
        // refusal that required the historical `_` there would miss these:
        // `apply_param` reads both as band 0's `phaserStages` all the same.
        expect(bodyOf('bacteria').addressesParameter('band00phaserStages')).toBe(false);
        expect(bodyOf('bacteria').addressesParameter('band0XphaserStages')).toBe(false);
    });

    // A near-miss of the refusal, so the prefix strip is pinned as the engine's
    // own reading rather than as a substring match: `phaserStagesTrim` is not
    // the refused name, and `band9_` is not a band the engine addresses.
    // `bandCount` and `band0_phaserStagesTrim` stay admitted too — neither is
    // a `band{digit}` prefix followed by the allocating name, so reading the
    // prefix as loosely as the engine does must not sweep them in.
    it('refuses only the allocating names themselves', () => {
        expect(bodyOf('bacteria').addressesParameter('phaserStagesTrim')).toBe(true);
        expect(bodyOf('bacteria').addressesParameter('band0_phaserRate')).toBe(true);
        expect(bodyOf('bacteria').addressesParameter('bandCount')).toBe(true);
        expect(bodyOf('bacteria').addressesParameter('band0_phaserStagesTrim')).toBe(true);
    });

    // A key no built-in's vocabulary could ever spell refuses by shape,
    // exactly as `BuiltinParamName::parse` refuses it on the Rust side.
    it('refuses a key shaped unlike any built-in name', () => {
        expect(bodyOf('bacteria').addressesParameter('crossover-slope')).toBe(false);
        expect(bodyOf('bacteria').addressesParameter('not a name')).toBe(false);
        expect(bodyOf('bacteria').addressesParameter('')).toBe(false);
    });
});

describe('the proof body', () => {
    // The chain spells its own parameters in snake_case and project truth
    // authors the same ids, so there is no table to consult — the id a panel
    // writes already is the name `ProofChain::set_param` takes.
    it('keeps the names the project already stores, because the chain answers to those names', () => {
        expect(bodyOf('proof').parameterName('lim_ceiling')).toBe('lim_ceiling');
        expect(bodyOf('proof').projectPatch({ lim_ceiling: -0.3 })).toEqual({ lim_ceiling: -0.3 });
    });

    // The five order keys are what no `SetParam` behind the record could stand
    // in for: `ProofChain` has no arm for them at all, and `ProofBody` is what
    // turns them into the chain's own `reorder`. A record that dropped them
    // would open every saved project at the factory module order.
    it('carries the module order the record spells', () => {
        expect(
            bodyOf('proof').projectPatch({
                chain_order_0: 4,
                chain_order_1: 0,
                chain_order_2: 1,
                chain_order_3: 2,
                chain_order_4: 3,
            })
        ).toEqual({ chain_order_0: 4, chain_order_1: 0, chain_order_2: 1, chain_order_3: 2, chain_order_4: 3 });
    });

    // The wire narrows every value to an `f32`, and shape is the whole of what
    // the carrier refuses by: a non-number has no value to send, and a key a
    // hyphen or a space breaks the shape would refuse the whole batch if it
    // reached the wire, so both are dropped here first.
    it('drops an entry the wire has no number to send, or a key shaped unlike any built-in name', () => {
        expect(
            bodyOf('proof').projectPatch({
                lim_ceiling: -0.3,
                presetName: 'Loud',
                'not-a-name': 1,
            })
        ).toEqual({ lim_ceiling: -0.3 });
    });

    // The record is the mapper's, and the mapper reads a device's bypass from
    // the record's own `bypassed` field. The graph-owned name travels with it
    // all the same rather than being filtered here: `ProofBody::load_patch`
    // routes the record through the same door the audio thread uses, which is
    // where it is dropped, so no second rule is needed on this side.
    it('leaves the graph-owned name in the record for the body to drop', () => {
        expect(bodyOf('proof').projectPatch({ bypass: 1, ab_bypass: 1, lim_ceiling: -0.3 })).toEqual({
            bypass: 1,
            ab_bypass: 1,
            lim_ceiling: -0.3,
        });
    });

    // The chain's vocabulary is eight EQ bands, four dynamics bands, four
    // exciter bands, the imager, the limiter and the ditherer, each addressed
    // by a stage prefix the chain decodes itself, so admission is the shape
    // check — with the one name the graph owns taken back out.
    it('admits a well-shaped id, whichever stage it is prefixed for', () => {
        expect(bodyOf('proof').addressesParameter('eq_band0_gain')).toBe(true);
        expect(bodyOf('proof').addressesParameter('dyn_band2_ratio')).toBe(true);
        expect(bodyOf('proof').addressesParameter('img_width1')).toBe(true);
        expect(bodyOf('proof').addressesParameter('lim_lookahead')).toBe(true);
        expect(bodyOf('proof').addressesParameter('dither_bits')).toBe(true);
        expect(bodyOf('proof').addressesParameter('chain_order_3')).toBe(true);
    });

    // A live single-key write of the graph-owned name is refused by this gate,
    // because the native door drops it: reporting it as carried would leave the
    // write nowhere at all. The device's bypass is the graph's own command.
    it('refuses the one name the graph owns', () => {
        expect(bodyOf('proof').addressesParameter('bypass')).toBe(false);
    });

    // The panel's A/B compare returns the latency-aligned dry signal from the
    // head of the chain, and the native body runs that arm, so a compare pressed
    // while the session rolls natively has to reach the carrier that is
    // sounding. Runtime-only in the project is about persistence, not about
    // which carrier hears it.
    it('addresses the A/B compare so a natively carried chain hears it', () => {
        expect(bodyOf('proof').addressesParameter('ab_bypass')).toBe(true);
    });

    // A near-miss of the refusal, so the name is pinned as itself rather than
    // as a substring match: it is neither a prefix nor a suffix of a chain name
    // the body must keep addressing.
    it('refuses unknown near-misses while retaining actual stage bypass', () => {
        expect(bodyOf('proof').addressesParameter('bypassed')).toBe(false);
        expect(bodyOf('proof').addressesParameter('dyn_bypass')).toBe(true);
    });

    // A key no built-in's vocabulary could ever spell refuses by shape,
    // exactly as `BuiltinParamName::parse` refuses it on the Rust side.
    it('refuses a key shaped unlike any built-in name', () => {
        expect(bodyOf('proof').addressesParameter('chain-order-0')).toBe(false);
        expect(bodyOf('proof').addressesParameter('not a name')).toBe(false);
        expect(bodyOf('proof').addressesParameter('')).toBe(false);
    });
});

describe('the dutch oven body', () => {
    // The reverb spells its own parameters in snake_case and project truth
    // authors the same ids, so there is no table to consult — the id a panel
    // writes already is the name `ProofChamberInstance::set_param` takes.
    it('keeps the names the project already stores, because the reverb answers to those names', () => {
        expect(bodyOf('dutch-oven').parameterName('decay')).toBe('decay');
        expect(bodyOf('dutch-oven').projectPatch({ decay: 0.8 })).toEqual({ decay: 0.8 });
    });

    // `fdn_damping_version` is the one name the record carries that no panel
    // shows: `addDevice` merges the descriptor's `internalParameterValues` into
    // `parameterValues` at creation. Dropping it here would open every saved
    // FDN patch on the legacy damping curve. `algorithm` decides which of the
    // five engines renders at all, and `decay_eq_3` is one of the six
    // decay-rate EQ bands — all three travel in the record like any other name.
    it('carries the engine selection, the decay-rate EQ and the internal damping version', () => {
        expect(
            bodyOf('dutch-oven').projectPatch({
                algorithm: 1,
                fdn_damping_version: 2,
                decay_eq_3: 2,
            })
        ).toEqual({ algorithm: 1, fdn_damping_version: 2, decay_eq_3: 2 });
    });

    // The wire narrows every value to an `f32`, and shape is the whole of what
    // the carrier refuses by: a non-number has no value to send, and a key a
    // hyphen or a space breaks the shape would refuse the whole batch if it
    // reached the wire, so both are dropped here first.
    it('drops an entry the wire has no number to send, or a key shaped unlike any built-in name', () => {
        expect(
            bodyOf('dutch-oven').projectPatch({
                decay: 0.8,
                presetName: 'Cathedral',
                'not-a-name': 1,
            })
        ).toEqual({ decay: 0.8 });
    });

    // Admission is the shape check and nothing narrower: the vocabulary is a
    // union across the engines an `algorithm` write selects between, and a name
    // the selected engine has no arm for is dropped by that engine exactly as
    // it is under the worklet. No name is withheld — the device's bypass is not
    // a parameter here, it is the record's own `bypassed` field.
    it('admits a well-shaped id, whichever engine answers it', () => {
        expect(bodyOf('dutch-oven').addressesParameter('mix')).toBe(true);
        expect(bodyOf('dutch-oven').addressesParameter('decay_eq_5')).toBe(true);
        expect(bodyOf('dutch-oven').addressesParameter('algorithm')).toBe(true);
        expect(bodyOf('dutch-oven').addressesParameter('vintage')).toBe(true);
    });

    // A key no built-in's vocabulary could ever spell refuses by shape, exactly
    // as `BuiltinParamName::parse` refuses it on the Rust side.
    it('refuses a key shaped unlike any built-in name', () => {
        expect(bodyOf('dutch-oven').addressesParameter('decay-eq-5')).toBe(false);
        expect(bodyOf('dutch-oven').addressesParameter('not a name')).toBe(false);
        expect(bodyOf('dutch-oven').addressesParameter('')).toBe(false);
    });
});

/**
 * Toaster's vocabulary is welded in a chain rather than restated here, the way
 * Grand Boule's is. `descriptorEngineParamWeld.spec.ts` holds every
 * `TOASTER_DESCRIPTOR` parameter id to an entry in `TOASTER_KIT_PARAM_NAMES`
 * (with `swing` exempted there, host-side by design). What is left for this
 * file is the last link: that the registry entry actually answers through that
 * table, rather than through identity or a private copy of it.
 *
 * The kit itself — everything `deviceState` carries — is deliberately outside
 * this body's vocabulary: `parameterValues` never holds it, so `projectPatch`
 * has nothing to translate for it, and `projectDeviceForNativeBody` is where
 * it actually reaches the record.
 */
describe('the toaster body', () => {
    it('spells a project id in the instrument vocabulary the engine matches on', () => {
        expect(bodyOf('toaster').parameterName('masterGain')).toBe('master_gain');
        expect(bodyOf('toaster').projectPatch({ masterGain: 0.8, swing: 0.25 })).toEqual({
            master_gain: 0.8,
            swing: 0.25,
        });
    });

    // Project truth's `parameterValues` is an open record — a preset name, a
    // panel's own view state, whatever has been persisted there — and a key the
    // engine cannot parse fails the whole chain mapping, not just its own write.
    it('drops an entry the instrument does not address or the wire cannot send', () => {
        expect(bodyOf('toaster').projectPatch({ masterGain: 0.8, presetName: 'Plain Bread', kitLocked: true })).toEqual(
            { master_gain: 0.8 }
        );
    });

    it('spells every id in the table as a name the engine parameter carrier admits', () => {
        const paramIds = Object.keys(TOASTER_KIT_PARAM_NAMES);

        expect(paramIds.length).toBeGreaterThan(0);
        for (const paramId of paramIds) {
            expect(bodyOf('toaster').parameterName(paramId)).toBe(TOASTER_KIT_PARAM_NAMES[paramId]);
            expect(bodyOf('toaster').parameterName(paramId)).toMatch(BUILTIN_PARAM_NAME_SHAPE);
        }
    });

    // The engine is addressed in camelCase and answers in snake_case, so the
    // engine's own spelling of a parameter is not a project id and must not
    // resolve — admitting it would let a lane author a name the body then hands
    // through unchanged, bypassing the table this whole chain is welded to.
    it('resolves every id in the table, and refuses the engine spelling or an unknown id', () => {
        for (const paramId of Object.keys(TOASTER_KIT_PARAM_NAMES)) {
            expect(bodyOf('toaster').addressesParameter(paramId)).toBe(true);
        }
        expect(bodyOf('toaster').addressesParameter('master_gain')).toBe(false);
        expect(bodyOf('toaster').addressesParameter('bogus')).toBe(false);
    });
});

/**
 * Levain's own vocabulary, read through the module's published translation
 * rather than restated here.
 *
 * The sampler is the one body built from staged material rather than from its
 * record: the bank key reaches the wire through `projectDeviceForNativeBody`,
 * and the articulation choice through the same merge. What this table owes is
 * the *rest* — the patch fields and the wider ensemble surface a lane can
 * author — spelled as names the engine can parse.
 */
describe('the levain body', () => {
    // The one vocabulary this table does not hold itself: Levain delivers its
    // panel writes into AudioEngine, so its map arrives through the runtime
    // sink the composition root registers (`nativeBuiltinParameterNames.ts`)
    // rather than through an import that would close a cycle. The map itself is
    // still the module's own, read through its published translation.
    beforeEach(() => {
        setAudioDeviceRuntimeSink({
            ...createNoopAudioDeviceRuntimeSink(),
            nativeBuiltinParameterName: ({ deviceType, paramId }) =>
                deviceType === 'levain' ? getLevainEngineParameterName({ paramId }) : null,
        });
    });

    afterEach(() => {
        setAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    });

    it('spells a project id in the engine vocabulary the sampler matches on', () => {
        expect(bodyOf('levain').parameterName('masterGain')).toBe('master_gain');
        expect(bodyOf('levain').projectPatch({ masterGain: 0.8, autoDivisiSize: 4 })).toEqual({
            master_gain: 0.8,
            auto_divisi_size: 4,
        });
    });

    it('spells the project id whose engine name differs from it', () => {
        expect(bodyOf('levain').parameterName('humanize')).toBe('humanize_amount');
        expect(bodyOf('levain').projectPatch({ humanize: 0.4 })).toEqual({ humanize_amount: 0.4 });
    });

    // Project truth's `parameterValues` is an open record, and a key the engine
    // cannot parse fails the whole chain mapping, not just its own write.
    it('drops an entry the sampler does not address or the wire cannot send', () => {
        expect(
            bodyOf('levain').projectPatch({ masterGain: 0.8, presetName: 'Lush Strings', filterCutoff: 0.5 })
        ).toEqual({ master_gain: 0.8 });
    });

    it('spells every automatable id the descriptor publishes as a name the carrier admits', () => {
        const paramIds = (getPluginById('levain')?.parameters ?? [])
            .filter((parameter) => parameter.automatable)
            .map((parameter) => parameter.id);

        expect(paramIds.length).toBeGreaterThan(0);
        for (const paramId of paramIds) {
            expect(bodyOf('levain').parameterName(paramId)).toBe(getLevainEngineParameterName({ paramId }));
            expect(bodyOf('levain').parameterName(paramId)).toMatch(BUILTIN_PARAM_NAME_SHAPE);
            expect(bodyOf('levain').addressesParameter(paramId)).toBe(true);
        }
    });

    // The engine's own snake_case spelling is not a project id and must not
    // resolve: admitting it would let a lane author a name the body then hands
    // through unchanged, bypassing the translation this chain is welded to.
    it('refuses the engine spelling and an unknown id', () => {
        expect(bodyOf('levain').addressesParameter('master_gain')).toBe(false);
        expect(bodyOf('levain').addressesParameter('bogus')).toBe(false);
    });

    // The articulation is a string in project truth, so `parameterValues`
    // never holds it and this table has nothing to translate — it reaches the
    // record through `projectDeviceForNativeBody`'s device-state merge. What
    // must agree is the *name* the two routes use, or the merge would write a
    // key the body already spells differently.
    it('spells the articulation under the name the device-state projection emits', () => {
        const projected = projectLevainDeviceStateToNativePatch({
            deviceState: { version: 1, data: { instrumentId: 'violin-1', currentArticulation: 'staccato' } },
        });

        expect(Object.keys(projected ?? {})).toEqual([bodyOf('levain').parameterName('currentArticulation')]);
        expect(bodyOf('levain').projectPatch({})).toEqual({});
    });
});

describe('the knead body', () => {
    it('keeps the names the project already stores, because the engine answers to those names', () => {
        expect(bodyOf('knead').parameterName('shift_semitones')).toBe('shift_semitones');
        expect(bodyOf('knead').projectPatch({ shift_semitones: 3 })).toEqual({ shift_semitones: 3 });
    });

    it('drops an entry the wire has no number to send', () => {
        expect(bodyOf('knead').projectPatch({ shift_semitones: 3, label: 'up a third' })).toEqual({
            shift_semitones: 3,
        });
    });

    // `DeviceParam::from_name` (`crates/daw-engine/src/timeline.rs`) is the
    // closed set this mirrors. Knead's own descriptor declares no parameters
    // at all, so this is the only thing that stops the descriptor law from
    // admitting any id a lane can spell for it (#3893). Welded against the
    // Rust arms themselves — a hard-coded list on either side could drift
    // without either side noticing, the way `KNEAD_ENGINE_PARAM_NAMES` and
    // `DeviceParam::from_name` could before this case read one from the other.
    it('resolves exactly the arms DeviceParam::from_name matches, and nothing else', () => {
        const engineArms = readKneadEngineArmsFromRust();
        // Presence pin: a broken extraction (a truncated body, a signature the
        // regex no longer matches) would yield an empty set, and every
        // assertion below would pass vacuously against it.
        expect(engineArms.length).toBeGreaterThan(0);

        for (const name of engineArms) {
            expect(bodyOf('knead').addressesParameter(name)).toBe(true);
        }

        // Names outside the arms the body must still refuse — including the
        // camelCase spelling of a real arm, since the wire is a snake_case
        // vocabulary and the body must not fold case to admit it.
        const probeNames = ['pitch', 'mix', 'formant', 'shiftSemitones'];
        for (const name of probeNames) {
            expect(bodyOf('knead').addressesParameter(name)).toBe(false);
        }

        // The "nothing else" direction, made mechanical rather than sampled: a
        // candidate universe of the real arms, the probe names, and every id a
        // Fermenter lane can author, filtered down to what the body actually
        // admits, must equal the arm set exactly. A name added to the body's
        // admission on either side without a matching Rust arm — or a Rust arm
        // the body stops admitting — moves this set away from `engineArms`.
        const candidateUniverse = new Set([...engineArms, ...probeNames, ...FERMENTER_PARAMS.map((param) => param.id)]);
        const admitted = [...candidateUniverse].filter((name) => bodyOf('knead').addressesParameter(name));

        expect(new Set(admitted)).toEqual(new Set(engineArms));
    });
});

describe('the scoring body', () => {
    it('keeps the names the project already stores, because the engine answers to those names', () => {
        expect(bodyOf('native-scoring').parameterName('a4_hz')).toBe('a4_hz');
        expect(bodyOf('native-scoring').projectPatch({ a4_hz: 442 })).toEqual({ a4_hz: 442 });
    });

    it('drops an entry the wire has no number to send, and one the body has no arm for', () => {
        expect(bodyOf('native-scoring').projectPatch({ a4_hz: 442, tone: 'on', windowSize: 2048 })).toEqual({
            a4_hz: 442,
        });
    });

    // `ScoringEngine::set_param` (`crates/scoring/src/lib.rs`) is the closed
    // set this mirrors, less the two names `ScoringBody` refuses at both its
    // doors (`SCORING_NATIVE_REFUSED`, `crates/daw-engine/src/scheduler/devices/scoring.rs`).
    // Welded against the Rust sources themselves the same way Knead's is: the
    // Tuner's descriptor declares no parameters, so nothing else stops a
    // lane's id from reaching a door the engine would drop it at.
    //
    // The set equality is read from the module's own initializer rather than
    // probed name by name. A loop over a sample of names cannot see a literal
    // the sample does not mention, so an id added to the renderer's set — one
    // the engine has no arm for, or one it refuses — would keep a probing
    // version of this case green.
    it('resolves exactly the arms ScoringEngine::set_param matches less the refused ones', () => {
        const engineArms = readScoringEngineArmsFromRust();
        const refused = readScoringNativeRefusedFromRust();
        const rendererNames = readScoringRendererNamesFromTs();
        // Presence pins: a broken extraction would yield an empty set and
        // every assertion below would pass vacuously against it.
        expect(engineArms.length).toBeGreaterThan(0);
        expect(refused.length).toBeGreaterThan(0);
        expect(rendererNames.length).toBeGreaterThan(0);

        const admitted = engineArms.filter((name) => !refused.includes(name));
        expect(new Set(rendererNames)).toEqual(new Set(admitted));

        for (const name of admitted) {
            expect(bodyOf('native-scoring').addressesParameter(name)).toBe(true);
            expect(bodyOf('native-scoring').projectPatch({ [name]: 1 })).toEqual({ [name]: 1 });
        }

        // The refused names have arms on the Rust side and are still not
        // addressable: a command spent on one is dropped at the body's door,
        // and a record carrying one must not be mapped into a patch.
        for (const name of refused) {
            expect(bodyOf('native-scoring').addressesParameter(name)).toBe(false);
            expect(bodyOf('native-scoring').projectPatch({ [name]: 1 })).toEqual({});
        }

        // Names outside the arms, including the camelCase spelling of a real
        // one: the wire is a snake_case vocabulary and the body must not fold
        // case to admit an id.
        const probeNames = ['a4Hz', 'pitch', 'mix', 'bypass', 'noteIndex'];
        for (const name of probeNames) {
            expect(bodyOf('native-scoring').addressesParameter(name)).toBe(false);
            expect(bodyOf('native-scoring').projectPatch({ [name]: 1 })).toEqual({});
        }
    });
});

describe('native Grinder full-network patch classification', () => {
    function importedEntry(): NonNullable<typeof grinderNeuralLibraryStore.value>['entries'][number] {
        return {
            id: 'imported',
            source: 'imported',
            name: 'Linear reference',
            family: 'Reference',
            placement: 'amp-capture',
            description: 'test',
            importedAt: 1,
            sourceFileName: 'linear.nam',
            sourceFileText: null,
            profile: {
                derivedFrom: 'nam',
                sourceArchitecture: 'Linear',
                sourceSampleRate: 48000,
                sourceWeightCount: 2,
                preferredTier: 'standard',
                inputDrive: 1,
                asymmetry: 0,
                outputTrim: 1,
                contourMix: 0,
                recurrentBias: 0,
                convWeights: [[0, 1, 0]],
                modelDigest: '0001-0002-0003-0004',
                model: {
                    architecture: 'Linear',
                    version: null,
                    sampleRate: 48000,
                    config: { receptive_field: 2, bias: false },
                    weights: [0.25, -0.5],
                },
            },
        };
    }

    function savedRecord() {
        return {
            neuralModelMode: 1,
            neuralModelSlot: 0,
            neuralCustomTier: 0,
            neuralCustomInputDrive: 1,
            neuralCustomAsymmetry: 0,
            neuralCustomOutputTrim: 1,
            neuralCustomContourMix: 0,
            neuralCustomLstmBias: 0,
            neuralCustomConvWeight0_0: 0,
            neuralCustomConvWeight0_1: 1,
            neuralCustomConvWeight0_2: 0,
            neuralCustomModelDigest0: 1,
            neuralCustomModelDigest1: 2,
            neuralCustomModelDigest2: 3,
            neuralCustomModelDigest3: 4,
        };
    }

    afterEach(() => {
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
    });
    it('lets an explicit imported record resolve its actual model ahead of a retained factory slot', () => {
        const entry = importedEntry();
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, hydrated: true, entries: [entry] });
        const record = savedRecord();
        const body = bodyOf('grinder');
        const modelJson = body.neuralPatch?.(record);
        expect(typeof modelJson).toBe('string');
        expect(JSON.parse(modelJson ?? 'null')).toEqual({
            architecture: 'Linear',
            sample_rate: 48000,
            config: { receptive_field: 2, bias: false },
            weights: [0.25, -0.5],
        });
        expect(body.neuralPatch?.({ neuralModelMode: 'imported', neuralModelSlot: 0, modelJson })).toBe(modelJson);
        expect(body.projectPatch({ neuralModelMode: 'imported', neuralModelSlot: 0, modelJson, gain: 5 })).toEqual({
            gain: 5,
        });
        expect(body.neuralPatch?.({ ...record, neuralModelMode: 0 })).toBeNull();
        expect(body.neuralPatch?.({ neuralModelSlot: 1 })).toBeNull();
    });

    it('keeps structured model content and distinguishes clear, legacy and ordinary scalar writes', () => {
        const body = bodyOf('grinder');
        const modelJson = '{"architecture":"Linear","config":{"receptive_field":1,"bias":false},"weights":[0.5]}';
        expect(body.neuralPatch?.({ neuralModelMode: 'imported', modelJson, profile: { modelDigest: 'hint' } })).toBe(
            modelJson
        );
        expect(() => body.neuralPatch?.({ neuralModelMode: 'imported', profile: { modelDigest: 'hint' } })).toThrow(
            /unavailable/
        );
        expect(() => body.neuralPatch?.({ neuralModelMode: 'imported', profile: { modelDigest: 'hint' } })).toThrow(
            TypeError
        );
        expect(body.neuralPatch?.({ neuralModelMode: 'imported', profile: { modelDigest: null } })).toBeNull();
        expect(body.neuralPatch?.({ neuralModelMode: 'builtin', neuralModelSlot: 2 })).toBeNull();
        expect(body.neuralPatch?.({ gain: 5, neuralModelMode: 1 })).toBeUndefined();
    });

    it('refuses unavailable and ambiguous library content through the numeric patch door', () => {
        const record = savedRecord();
        const body = bodyOf('grinder');
        expect(() => body.neuralPatch?.(record)).toThrow(
            'Imported Grinder NAM content is unavailable in the neural library'
        );
        const entry = importedEntry();
        const different = importedEntry();
        different.profile.model = { ...different.profile.model!, weights: [0.5, -0.5] };
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, entries: [entry, different] });
        expect(() => body.neuralPatch?.(record)).toThrow(
            'Imported Grinder NAM identity is ambiguous in the neural library'
        );
        const missing = { ...entry, profile: { ...entry.profile, model: null } };
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, entries: [entry, missing] });
        expect(() => body.neuralPatch?.(record)).toThrow(
            'Imported Grinder NAM identity is ambiguous in the neural library'
        );
    });

    it('keeps native byte admission on the numeric patch read while the library read preserves all content', () => {
        const entry = importedEntry();
        const model = entry.profile.model;
        if (!model) {
            throw new Error('Full model fixture is required');
        }
        const config = { ...model.config, description: '' };
        entry.profile.model = { ...model, config };
        grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, entries: [entry] });
        const record = savedRecord();
        const overhead = new TextEncoder().encode(readGrinderNeuralModelContent(record)).byteLength;
        const body = bodyOf('grinder');
        for (const byteLength of [1_048_576, 1_048_577]) {
            entry.profile.model = {
                ...model,
                config: { ...config, description: `é${'x'.repeat(byteLength - overhead - 2)}` },
            };
            grinderNeuralLibraryStore.set({ ...DEFAULT_GRINDER_NEURAL_LIBRARY_STATE, entries: [entry] });
            const content = readGrinderNeuralModelContent(record);
            expect(new TextEncoder().encode(content).byteLength).toBe(byteLength);
            if (byteLength === 1_048_576) {
                expect(body.neuralPatch?.(record)).toBe(content);
            } else {
                expect(content?.length).toBe(1_048_576);
                expect(() => body.neuralPatch?.(record)).toThrow(
                    'Imported Grinder NAM exceeds the native model byte limit'
                );
            }
        }
    });
});

describe('Proof canonical native target admission', () => {
    it('keeps unknown shaped targets visible to native refusal instead of silently losing them', () => {
        expect(
            bodyOf('proof').projectPatch({ unknown_proof: 2, target_lufs: -14, target_mode: 0, lim_ceiling: -3 })
        ).toEqual({ unknown_proof: 2, lim_ceiling: -3 });
        for (const name of ['unknown_proof', 'eq_band0Xfreq', 'dyn_xover0_extra', 'chain_order_00', 'target_lufs']) {
            expect(bodyOf('proof').addressesParameter(name), name).toBe(false);
        }
        for (const name of ['eq_output_gain', 'dyneq_band3_range', 'match_amount', 'dyn_band2_solo', 'img_xover2']) {
            expect(bodyOf('proof').addressesParameter(name), name).toBe(true);
        }
    });
});

describe('the Transient Shaper native body', () => {
    it('admits exactly the real native body gain names and clamps finite patches', () => {
        const body = bodyOf('transient-shaper');
        expect(body).toMatchObject({
            soundsNotes: false,
            takesClipNoteReleases: true,
            latencyCompensatedByEngine: false,
        });
        const source = stripComments(
            readFileSync(
                resolve(REPO_ROOT, 'crates/daw-engine/src/scheduler/devices/effects/transient_shaper.rs'),
                'utf8'
            )
        );
        const start = source.indexOf('impl TransientShaperBody');
        expect(start).toBeGreaterThan(-1);
        const block = readBalancedBlock(source, source.indexOf('{', start));
        const names = [...block.matchAll(/"(\w+)"\s*=>/g)].map((match) => match[1]);
        expect(names).toEqual(['attackGain', 'sustainGain']);
        for (const name of names) {
            expect(body.addressesParameter(name!)).toBe(true);
            expect(body.parameterName(name!)).toBe(name);
        }
        for (const name of ['_resetEpoch', 'attack_gain', 'unknown']) {
            expect(body.addressesParameter(name)).toBe(false);
        }
        expect(body.projectPatch({ attackGain: 100, sustainGain: -100, _resetEpoch: 1, other: 1 })).toEqual({
            attackGain: 2,
            sustainGain: 0,
        });
        expect(body.projectPatch({ attackGain: Number.NaN, sustainGain: Number.POSITIVE_INFINITY })).toEqual({});
    });
});
