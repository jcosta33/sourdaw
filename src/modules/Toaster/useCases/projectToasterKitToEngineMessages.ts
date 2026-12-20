import {
    BALANCED_TOASTER_VOICES,
    CALIBRATED_TOM_ENGINE_PARAM,
    type DrumEngineType,
    HAND_PERCUSSION_ARTICULATION_PARAM,
    isHandPercussionArticulation,
    type PadState,
    RESONATOR_TUNING_PARAM,
    type ToasterKit,
} from '../models/ToasterKit';

import { getToasterEngineId } from './toasterEngineMap';

/**
 * A single control write addressed to a Toaster engine, in the shape `ToasterNode`
 * already posts for `setParam` and `setPadParam`.
 */
export type ToasterEngineMessage =
    { type: 'param'; name: string; value: number } | { type: 'padParam'; pad: number; name: string; value: number };

export type ProjectToasterKitToEngineMessagesInput = {
    kit: ToasterKit;
};

const HI_HAT_OPEN_FLAGS = new Map<DrumEngineType, 0 | 1>([
    ['hihat-open', 1],
    ['hihat-fm-open', 1],
    ['hihat-closed', 0],
    ['hihat-fm-closed', 0],
]);

function projectKitParameterMessages(kit: ToasterKit): ToasterEngineMessage[] {
    return [
        { type: 'param', name: 'voice_calibration', value: kit.voiceCalibration === BALANCED_TOASTER_VOICES ? 1 : 0 },
        { type: 'param', name: 'master_gain', value: kit.masterGain },
        { type: 'param', name: 'reverb_mix', value: kit.reverbMix },
        { type: 'param', name: 'reverb_decay', value: kit.reverbDecay },
        { type: 'param', name: 'delay_time', value: kit.delayTime },
        { type: 'param', name: 'delay_feedback', value: kit.delayFeedback },
        { type: 'param', name: 'delay_mix', value: kit.delayMix },
        { type: 'param', name: 'lofi_bits', value: kit.lofiBits },
        { type: 'param', name: 'lofi_rate', value: kit.lofiRate },
        { type: 'param', name: 'lofi_mix', value: kit.lofiMix },
        // A legacy kit must also reset an engine that last played a new kit.
        { type: 'param', name: 'circuit_crunch', value: kit.circuitCrunch === true ? 1 : 0 },
        { type: 'param', name: 'percussion_shaping', value: kit.percussionShaping === true ? 1 : 0 },
    ];
}

/**
 * Project a kit into the control writes an engine needs to *be* that kit.
 *
 * A Toaster's audible identity is not carried by `device.parameterValues` — that
 * holds only the four automatable kit-level numbers. Engine type, tuning, decay,
 * tone, drive, filtering and sends are pushed to the engine after construction,
 * and this is the single answer to "what does this kit send?" for every caller
 * that has to do the pushing: the live device-load subscriber, the preset loader,
 * and the offline render.
 *
 * They differ only in *when* they ask. The subscriber asks on every device load,
 * the preset loader on every preset, the offline render once at construction.
 * Keeping the projection pure is what lets the offline path reuse it without
 * acquiring a subscription or a store handle it has no business owning.
 *
 * `engine_type` is always sent before `engineParams`. The DSP treats that write as
 * the reset boundary for engine-specific pad storage, then these explicit kit
 * overrides are applied after the common controls. That ordering prevents a pad
 * from inheriting voicing from its previous engine while keeping initial load,
 * runtime reload, and offline construction on one exact message contract.
 */
export function projectToasterKitToEngineMessages({
    kit,
}: ProjectToasterKitToEngineMessagesInput): ToasterEngineMessage[] {
    const messages = projectKitParameterMessages(kit);

    for (let index = 0; index < kit.pads.length; index++) {
        const pad = kit.pads[index]!;

        const engineId = getToasterEngineId(pad.engineType, kit.modalVoicing);
        if (engineId !== undefined) {
            messages.push({ type: 'padParam', pad: index, name: 'engine_type', value: engineId });
        }

        // Each hat pair shares an engine ID. Send both articulations so
        // changing a pad from open to closed resets the stored open flag.
        const openFlag = HI_HAT_OPEN_FLAGS.get(pad.engineType);
        if (openFlag !== undefined) {
            messages.push({ type: 'padParam', pad: index, name: 'open', value: openFlag });
        }

        messages.push({ type: 'padParam', pad: index, name: 'volume', value: pad.volume });
        messages.push({ type: 'padParam', pad: index, name: 'pan', value: pad.pan });

        // Stated for both values, never omitted. Saying nothing on `true` is what
        // let a muted pad keep sounding after a device reload, a preset load or an
        // offline render; saying nothing on `false` would be the mirror defect,
        // because the engine keeps pad state across kit loads, so a pad muted under
        // the outgoing kit would stay muted under the incoming one.
        messages.push({ type: 'padParam', pad: index, name: 'muted', value: pad.muted ? 1 : 0 });

        // Stated for both values for the same reason as `muted`: the engine keeps
        // pad state across kit loads, so an omitted `false` would leave a pad
        // soloed under the kit that replaced the one it was soloed in — and with
        // solo that leaks further than mute does, because one stale soloed pad
        // silences every other pad on the device.
        messages.push({ type: 'padParam', pad: index, name: 'soloed', value: pad.soloed ? 1 : 0 });

        // The engine's choke handling has always been live (`Pad::choke_group`
        // is read at every note-on); until this message existed nothing ever
        // told it what the kit's grouping was, so the engine fell back to a
        // construction default keyed on pad index and the "C1" badge the pad
        // grid draws from `pad.chokeGroup` described a grouping the audio did
        // not have. Sent for group 0 too — "this pad chokes nothing" is a
        // statement the engine has to hear to unset a previous kit's grouping.
        messages.push({ type: 'padParam', pad: index, name: 'choke_group', value: pad.chokeGroup });
        messages.push({ type: 'padParam', pad: index, name: 'tune', value: pad.tune });
        messages.push({ type: 'padParam', pad: index, name: 'decay', value: pad.decay });
        messages.push({ type: 'padParam', pad: index, name: 'tone', value: pad.tone });
        messages.push({ type: 'padParam', pad: index, name: 'drive', value: pad.drive });
        messages.push({ type: 'padParam', pad: index, name: 'filter_cutoff', value: pad.filterCutoff });
        messages.push({ type: 'padParam', pad: index, name: 'filter_resonance', value: pad.filterResonance });
        messages.push({ type: 'padParam', pad: index, name: 'send_reverb', value: pad.sendReverb });
        messages.push({ type: 'padParam', pad: index, name: 'send_delay', value: pad.sendDelay });

        for (const [name, value] of projectPadEngineParams(pad, engineId)) {
            messages.push({ type: 'padParam', pad: index, name, value });
        }
    }

    // `ToasterNode.setParam`/`setPadParam` both refuse a non-finite value, so the
    // live callers were protected by the wrapper they write through. The offline
    // caller posts these at the worklet port directly and never touches that
    // wrapper. Filtering here is what keeps the two paths posting the same thing:
    // without it, a NaN a live session silently swallows would reach the DSP on
    // export only, and the export would stop matching the session.
    return messages.filter((message) => Number.isFinite(message.value));
}

function projectPadEngineParams(pad: PadState, engineId: number | undefined): [string, number][] {
    const {
        [RESONATOR_TUNING_PARAM]: resonatorTuning,
        [CALIBRATED_TOM_ENGINE_PARAM]: calibratedTomEngine = 0,
        ...engineParams
    } = pad.engineParams;
    normalizePadArticulations(engineParams, engineId);
    // The engine type write leaves articulation in place. A 909 without
    // an override must sound closed even on a pad that last played open.
    if (pad.engineType === 'hihat-909' && engineParams.open === undefined) {
        engineParams.open = 0;
    }

    // Reset each pad's authored choices even when the next kit has the same engine.
    return [
        [RESONATOR_TUNING_PARAM, resonatorTuning === 1 ? 1 : 0],
        [CALIBRATED_TOM_ENGINE_PARAM, Number.isFinite(calibratedTomEngine) ? calibratedTomEngine : 0],
        ...Object.entries(engineParams),
    ];
}

function normalizePadArticulations(
    engineParams: ToasterKit['pads'][number]['engineParams'],
    engineId: number | undefined
): void {
    const handPercussion = engineParams[HAND_PERCUSSION_ARTICULATION_PARAM];
    if (engineId === undefined) {
        // Without an engine-type write the previous articulation would persist.
        engineParams.cymbal_articulation = 0;
        engineParams[HAND_PERCUSSION_ARTICULATION_PARAM] = 0;
    } else if (handPercussion !== undefined && !isHandPercussionArticulation(handPercussion)) {
        // Reject fractional values before conversion to the engine's f32 rounds them.
        engineParams[HAND_PERCUSSION_ARTICULATION_PARAM] = 0;
    }
}
