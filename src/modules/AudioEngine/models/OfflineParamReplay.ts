import { orderDeviceParametersForReplay } from '#/utils/devicePatchPrecedence';

import { type ParamEngine } from './ParamEngine';

/**
 * The saved parameters replayed into a device built for an offline render, in
 * the order they are sent. The render's device setup and its latency capture
 * both read this list, so the engine the capture measures receives exactly the
 * writes the render's own instance receives.
 *
 * Proof's A/B is a runtime comparison, so a saved Proof record always renders
 * wet and its `ab_bypass` is never replayed. Grinder's active neural-source
 * filtering is enforced uniformly by `orderDeviceParametersForReplay`.
 */
export function listOfflineReplayedParameters(
    deviceType: string,
    parameterValues: Readonly<Record<string, number>>
): Array<[string, number]> {
    const isProof = deviceType.toLowerCase() === 'proof';
    return orderDeviceParametersForReplay(deviceType, parameterValues).filter(
        ([name]) => !(isProof && name === 'ab_bypass')
    );
}

type KneadParamEngine = {
    set_shift_semitones?(semitones: number): void;
};

/**
 * Write one `param` message into a Knead engine: the worklet's write and the
 * offline latency capture's. Knead's engine takes only its pitch shift by
 * message; every other name is dropped, as the worklet has always dropped it.
 * A non-finite value is refused rather than forwarded, because the processor
 * relays a message's value unchecked and the engine stores it as its shift.
 */
export function applyKneadParam(engine: KneadParamEngine, name: string, value: number): void {
    if (name !== 'shift_semitones' || !Number.isFinite(value)) {
        return;
    }
    engine.set_shift_semitones?.(value);
}

/**
 * Write one `param` message into a Proof Chamber engine: the worklet's write
 * and the offline latency capture's. `ProofChamberNode.setParam` already
 * refuses a non-finite value; the engine answers an unknown name by ignoring it.
 */
export function applyProofChamberParam(engine: ParamEngine, name: string, value: number): void {
    if (!Number.isFinite(value)) {
        return;
    }
    engine.set_param(name, value);
}
