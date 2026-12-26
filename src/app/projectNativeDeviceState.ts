import { type DeviceStateChunk } from '#/modules/Arrangement/stores';
import { captureOfflineGrandBoule, projectGrandBouleMorphToNativePatch } from '#/modules/GrandBoule/useCases';
import { projectLevainDeviceStateToNativePatch } from '#/modules/Levain/useCases';
import { projectToasterKitToNativePatch } from '#/modules/Toaster/useCases';
import { type NativeDspDeviceType, resolveNativeDspDeviceType } from '#/utils/nativeDspDeviceTypes';

export type ProjectNativeDeviceStateInput = {
    /** The device's id, so an arm reading its own per-device store can find it. */
    deviceId: string;
    /** Device type, as `projectDeviceForNativeBody` read it off the project. */
    deviceType: string;
    /** Project state that configures the device beyond `parameterValues`. */
    deviceState: DeviceStateChunk | undefined;
    /**
     * The device belongs to a supplied document rather than the live project:
     * project it as a freshly loaded document would, from `deviceState`
     * alone, whatever live per-device state shares its id.
     */
    projectOnly?: boolean;
    /** Null is an explicitly absent calibration; omission resolves it normally. */
    calibration?: Readonly<Record<string, number>> | null;
};

/**
 * What one native device projects to, once it can be answered.
 *
 * Takes `deviceId` alongside `deviceState` because not every projection reads
 * `deviceState` at all: part of Grand Boule's state — its MIDI calibration —
 * lives in its per-device store, so its arm looks that store up by `deviceId`
 * while decoding the chunk for the rest. An arm that does need a chunk answers
 * `null` when one has not been committed yet, the same "nothing to project"
 * answer a type with no projection at all gives.
 */
type ProjectDeviceState = (input: {
    deviceId: string;
    deviceState: DeviceStateChunk | undefined;
    projectOnly: boolean;
    calibration?: Readonly<Record<string, number>> | null;
}) => Readonly<Record<string, number>> | null;

/**
 * Every native-DSP device, and what of its `deviceState` a native body needs
 * folded into `parameterValues`.
 *
 * Mirrors `OFFLINE_DEVICE_HYDRATION` in `prepareOfflineDeviceSetup.ts`. `null`
 * is a decision, not a gap: most native bodies' whole DSP surface already
 * arrives as `parameterValues`, so there is nothing else to project. The table
 * stays exhaustive over `NativeDspDeviceType` so a new native device fails to
 * compile here until someone decides whether its native body needs anything
 * `parameterValues` cannot carry — the same reason that table exists.
 *
 * Ordered to match `NATIVE_DSP_DEVICE_TYPES` so the two tables read as one list.
 */
const NATIVE_DEVICE_STATE_PROJECTIONS: Record<NativeDspDeviceType, ProjectDeviceState | null> = {
    // Its patch reaches project truth as plain numbers; nothing else to project.
    fermenter: null,
    // Its kit — engine type, tuning, decay, tone, drive, filtering, sends — is
    // not a `parameterValues` entry at all: it is pushed as control writes from
    // `deviceState` (`projectToasterKitToEngineMessages`), so the native body
    // needs it folded in here the same way the web offline path pushes it after
    // construction (`prepareOfflineToaster`).
    toaster: ({ deviceState }) => (deviceState ? projectToasterKitToNativePatch({ deviceState }) : null),
    // The sampler's articulation choice is a string in `deviceState`, not a
    // `parameterValues` entry, and the engine takes it as the numeric
    // `current_articulation`. Its sample zones are not projected at all: they
    // reach the engine as a staged bank, which `nativeSampleBanks.ts` answers
    // for through this sink's own bank door.
    levain: ({ deviceState }) => (deviceState ? projectLevainDeviceStateToNativePatch({ deviceState }) : null),
    // No native body: Crumbs streaming is native-only through its own registry,
    // not through a built-in body.
    'builtin-crumbs': null,
    // Its knobs are a `parameterValues` table (`GrandBouleDspParamNames.ts`).
    // Its own `deviceState` also carries a piano-morph state
    // (`GrandBouleDeviceState.ts`) whose derived overrides
    // (`projectGrandBouleMorphState`) reach both the web offline worklet and
    // the rebuilt native body after the parameter table.
    //
    // What this arm does project is the state `parameterValues` cannot carry:
    // the temperament and preset voicing folded from the chunk (#4727) and the
    // MIDI calibration from the per-device store
    // (`createGrandBouleStore(deviceId)`), which is why the arm reads
    // `deviceId` too — a native body built fresh at Play must start on the
    // calibrated half-pedal edge (#4302) and on the saved tuning and voicing,
    // not the DSP's Equal/neutral defaults. The chunk is decoded through
    // `captureOfflineGrandBoule`, the same capture the offline render restores
    // from, so a rebuilt body and a bounce agree by construction; the capture
    // prefers the live store's voicing when one exists, which keeps the rebuilt
    // native body, the live web carrier, and the export capture in agreement —
    // all three derive from that one capture — and lets a Play during a drag
    // hear the previewed value. The store and the chunk part only across the
    // stale-mirror window `projectGrandBoulePersistedState` documents: a
    // genuinely uncommitted transient drag, whose in-flight preview the
    // document has not yet seen. Every document-origin change — a peer's
    // commit, an undo, a bulk load — reconciles the store through
    // `initGrandBouleDocumentReconciliation` (#4894), so the window closes
    // without a reload. The five snake_case names are the DSP's own
    // `set_param` vocabulary (`GrandBouleEngine::set_param`,
    // `crates/daw-dsp/src/grand_boule/engine.rs`), the same names
    // `prepareOfflineGrandBoule` posts; the `temperament` write rides as a
    // `set_param` name here because the native body has no message port — the
    // engine's dedicated `set_temperament` door is the live handle's
    // (`GrandBouleEngineHandle`), not a body-build record's.
    //
    // A supplied document (`projectOnly`) takes its voicing from its own chunk
    // and never the live store, which may belong to the live device it
    // rewrote; its calibration, never project state, is the live store's or a
    // fresh store's.
    'grand-boule': ({ deviceId, deviceState, projectOnly, calibration: capturedCalibration }) => {
        const { morph, calibration, voicing, sessionVoicing } = captureOfflineGrandBoule({
            deviceId,
            deviceState,
            projectOnly,
            calibration: capturedCalibration,
        });
        const sessionPatch =
            sessionVoicing === null
                ? null
                : {
                      stretch_amount: sessionVoicing.stretchAmount,
                      attack_bite: sessionVoicing.attackBite,
                  };
        if (deviceState === undefined) {
            if (sessionPatch === null) {
                return calibration;
            }
            return { ...sessionPatch, ...calibration };
        }
        const patch: Record<string, number> = {
            ...sessionPatch,
            ...projectGrandBouleMorphToNativePatch(morph),
            temperament: voicing.temperament,
            hammer_hardness: voicing.parameters.hammerHardness,
            tone_tilt: voicing.parameters.toneTilt,
            stereo_width: voicing.parameters.stereoWidth,
            velocity_curve: voicing.parameters.velocityCurve,
        };
        if (calibration !== null) {
            return { ...patch, ...calibration };
        }
        return patch;
    },
    // Every control the panel owns is a `GlutenPatch` key encoded to a number
    // and persisted as a `parameterValues` entry; nothing else to project.
    gluten: null,
    // Same shape as Gluten: every `CrustPatch` key is a `parameterValues` entry.
    crust: null,
    // The engine's own camelCase ids are the project's ids; nothing beyond
    // `parameterValues` for this body either.
    bacteria: null,
    // Same shape as Bacteria, including the dynamically named neural-profile
    // keys — all of them are `parameterValues` entries.
    grinder: null,
    // Its module order travels as `chain_order_N` parameters, already numeric
    // `parameterValues` entries; nothing else to project.
    proof: null,
    // The reverb's whole vocabulary — engine selection, decay-rate EQ, the
    // internal damping version — is a `parameterValues` entry.
    'dutch-oven': null,
    // No native body: the Tuner's `scoring` engine has no `write-device-parameter`
    // vocabulary of its own to receive a projected record.
    'native-scoring': null,
    // Knead's closed vocabulary is entirely `parameterValues` entries.
    knead: null,
    'transient-shaper': null,
};

/**
 * A device's `deviceState` as the numeric record its native body needs merged
 * into `parameterValues` (#3124).
 *
 * Registered as `AudioDeviceRuntimeSink.projectNativeDeviceState`, the
 * live/offline-via-native mirror of `prepareOfflineDeviceSetup` for the web
 * offline worklet path: both exist because `Device.deviceState` is opaque and
 * only the owning module may decode it, and both dispatch from the
 * composition root because the mapper (`buildDeviceChain` /
 * `projectDeviceForNativeBody`) may not import a device module's use cases
 * directly.
 */
export function projectNativeDeviceState(
    input: ProjectNativeDeviceStateInput
): Readonly<Record<string, number>> | null {
    const deviceType = resolveNativeDspDeviceType(input.deviceType);
    if (!deviceType) {
        return null;
    }

    const project = NATIVE_DEVICE_STATE_PROJECTIONS[deviceType];
    if (!project) {
        return null;
    }

    return project({
        deviceId: input.deviceId,
        deviceState: input.deviceState,
        projectOnly: input.projectOnly === true,
        calibration: input.calibration,
    });
}
