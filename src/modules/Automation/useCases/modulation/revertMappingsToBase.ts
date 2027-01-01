import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';

import { type ModulatorMapping } from '../../models/Modulator';
import { compoundModulationRestorePort } from '../../ports/compoundModulationRestore';

import { modulationDependenciesPort } from './modulationDependencies';
import { appliedModulationValues, modulationParamSlew } from './modulationSlewState';
import { readActiveModulationValue } from './readActiveModulationValue';
import { resolveModulationBinding } from './resolveModulationBinding';

/**
 * Write each mapping's persisted base value back to the engine once.
 *
 * The engine only ever sees modulated overrides (`applyModulationToEngine`
 * writes every tick while a mapping is live); removing the modulator or the
 * mapping simply stops the writes, which leaves the engine param frozen at the
 * last modulated value. This restores the persisted base so removal actually
 * "lets go" of the param. Called on removal paths, not on the scheduler hot
 * path. De-duplicates by destination so the same param is reverted once even if
 * several removed mappings target it.
 */
export function revertMappingsToBase(mappings: readonly ModulatorMapping[]): void {
    const protectedTargets = collectProtectedTargets(mappings);
    retireDestinations(mappings, protectedTargets);
    const reverted = new Set<string>();
    for (const mapping of mappings) {
        restoreDestination(mapping, protectedTargets, reverted);
    }
}

function collectProtectedTargets(mappings: readonly ModulatorMapping[]): Set<string> {
    const protectedTargets = new Set<string>();
    for (const mapping of mappings) {
        const device = trackStore.value?.tracks
            .find((track) => track.id === mapping.targetTrackId)
            ?.devices.find((candidate) => candidate.id === mapping.targetDeviceId);
        if (!device) {
            continue;
        }
        // Keep the existing modulation-port failure first when a live target is present.
        modulationDependenciesPort.read();
        const linked = compoundModulationRestorePort.read().kept(device, mapping.targetParamId);
        if (!linked) {
            continue;
        }
        for (const paramId of [mapping.targetParamId, ...Object.keys(linked)]) {
            protectedTargets.add(`${mapping.targetTrackId} ${mapping.targetDeviceId} ${paramId}`);
        }
    }
    return protectedTargets;
}

function retireDestinations(mappings: readonly ModulatorMapping[], protectedTargets: Set<string>): void {
    for (const mapping of mappings) {
        const key = `${mapping.targetTrackId} ${mapping.targetDeviceId} ${mapping.targetParamId}`;
        if (
            !protectedTargets.has(key) ||
            readActiveModulationValue(mapping.targetTrackId, mapping.targetDeviceId, mapping.targetParamId) ===
                undefined
        ) {
            appliedModulationValues.delete(key);
        }
    }
}

function restoreDestination(mapping: ModulatorMapping, protectedTargets: Set<string>, reverted: Set<string>): void {
    const key = `${mapping.targetTrackId} ${mapping.targetDeviceId} ${mapping.targetParamId}`;
    if (reverted.has(key)) {
        return;
    }
    const binding = resolveModulationBinding(mapping);
    if (!binding) {
        return;
    }
    const targetOwner = resolveEligibleDeviceWriteTarget(mapping.targetDeviceId);
    if (targetOwner.status !== 'eligible' || targetOwner.trackId !== mapping.targetTrackId) {
        return;
    }
    reverted.add(key);
    const linked = compoundModulationRestorePort.read().kept(binding.device, mapping.targetParamId);
    let source: number | undefined;
    if (protectedTargets.has(key)) {
        const modulation = readActiveModulationValue(targetOwner.trackId, targetOwner.deviceId, mapping.targetParamId);
        source = compoundModulationRestorePort
            .read()
            .readAutomation(targetOwner.trackId, targetOwner.deviceId, mapping.targetParamId);
        if (modulation !== undefined || (!linked && source !== undefined)) {
            return;
        }
    }
    // A later mapping starts its slew from its new effective value.
    modulationParamSlew.delete(key);
    if (linked) {
        writeLinkedRestore({ mapping, binding, targetOwner, linked, source });
        return;
    }
    modulationDependenciesPort
        .read()
        .updateDeviceParam(targetOwner.trackId, targetOwner.deviceId, mapping.targetParamId, binding.baseValue);
}

function writeLinkedRestore(input: {
    mapping: ModulatorMapping;
    binding: NonNullable<ReturnType<typeof resolveModulationBinding>>;
    targetOwner: { trackId: string; deviceId: string };
    linked: NonNullable<ReturnType<ReturnType<typeof compoundModulationRestorePort.read>['kept']>>;
    source: number | undefined;
}): void {
    const { mapping, binding, targetOwner, linked, source } = input;
    const port = compoundModulationRestorePort.read();
    let derived: Readonly<Record<string, number>> | undefined;
    if (source !== undefined) {
        derived = port.derive(binding.device.type, mapping.targetParamId, source);
    }
    const values: [string, number][] = [[mapping.targetParamId, source ?? binding.baseValue]];
    for (const [paramId, entry] of Object.entries(linked)) {
        const value =
            readActiveModulationValue(targetOwner.trackId, targetOwner.deviceId, paramId) ??
            port.readAutomation(targetOwner.trackId, targetOwner.deviceId, paramId) ??
            derived?.[paramId] ??
            entry.value;
        if (value !== null) {
            values.push([paramId, value]);
        }
    }
    port.write(targetOwner.trackId, targetOwner.deviceId, values);
}
