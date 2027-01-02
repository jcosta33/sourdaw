import { listBacteriaBandWriteTargets } from '#/utils/bacteriaParameterReplay';

import { nativeCrumbsParamWriter } from '../../ports/nativeCrumbsParamWriter';
import { readDeviceOnStrip } from '../../stores/readDeviceOnStrip';
import { isCrumbsChainDevice } from '../livePlayback/isCrumbsChainDevice';
import { pendingNativeDeviceInserts } from '../livePlayback/pendingNativeDeviceInserts';

import { nativeBuiltinWriteTarget } from './nativeBuiltinWriteTarget';
import { writeNativeBuiltinParameters } from './writeNativeBuiltinParameters';
import { writeWebDeviceParam } from './writeWebDeviceParam';

/**
 * Apply one project device parameter to the DSP.
 *
 * The declared range binds here rather than at each caller. Twenty call sites
 * reach the engine this way — the synth param bridges, preset load, the
 * project-open strip rebuild, `addDevice` defaults, automation and modulation —
 * and clamping any subset of them produces the worse failure, not a better one:
 * the store row lands inside the declared range while the audible value does
 * not, and the two then disagree about what the parameter is.
 *
 * The store-side twin is `persistDeviceParam`, which clamps with the device
 * already in hand; both read the same law so there is one definition of what a
 * declared range means.
 *
 * The Web Audio write always happens: while the native session carries the
 * device it is the sound, but its Web Audio node is the strip's fallback
 * carrier, silent only for as long as the session holds the gate closed on it,
 * and it has to already hold the current value for the moment that gate
 * reopens at Stop. The native send in {@link nativeBuiltinWriteTarget} is
 * additive on top of that, in the engine's own name for the parameter. A
 * rolling insert uses the same session queue and must report the new body
 * before the write can reach it. The acknowledged path leaves
 * through {@link writeNativeBuiltinParameters}, so this door and the
 * engine-named door of a built-in whose controls are not `parameterValues`
 * entries share one send path. Scalar Gain also reaches a realized hosted
 * rack when its plugin joined after the carrier sets were projected.
 */
export function updateDeviceParam(
    trackId: string,
    deviceId: string,
    paramId: string,
    value: number,
    runtimeOwner?: symbol
): void {
    const clamped = writeWebDeviceParam({ trackId, deviceId, paramId, value }, runtimeOwner);
    const device = readDeviceOnStrip(trackId, deviceId);
    if (device?.type === 'bacteria') {
        const targets = listBacteriaBandWriteTargets(paramId, (bandId) =>
            Object.hasOwn(device.parameterValues, bandId)
        );
        if (targets.length === 0) {
            return;
        }
        if (targets[0] !== paramId) {
            const writes = targets.map((target) => [target, clamped] as const);
            if (!pendingNativeDeviceInserts.writeParameters(trackId, deviceId, writes)) {
                writeNativeBuiltinParameters(trackId, deviceId, Object.fromEntries(writes));
            }
            return;
        }
    }

    if (pendingNativeDeviceInserts.writeParameter(trackId, deviceId, paramId, clamped)) {
        return;
    }
    const body = nativeBuiltinWriteTarget(trackId, deviceId, device?.type ?? null);
    if (body) {
        writeNativeBuiltinParameters(trackId, deviceId, { [body.parameterName(paramId)]: clamped });
        return;
    }
    if (device && isCrumbsChainDevice(device.type)) {
        nativeCrumbsParamWriter.write({ deviceId, paramId, value: clamped });
        return;
    }
    pendingNativeDeviceInserts.writeAcknowledgedLateHostedGain(trackId, deviceId, paramId, clamped);
}
