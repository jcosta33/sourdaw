import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';

import { keptLinkedDeviceParameterValues, linkedDeviceParameterValues } from '#/modules/Arrangement/useCases';

import { type ModulatorMapping } from '../../models/Modulator';

import { readCompoundModulationRestore } from './compoundModulationRestore';
import { readActiveModulationValue } from './readAppliedModulationValue';
import { modulationDependenciesPort } from './modulationDependencies';
import { appliedModulationValues, modulationParamSlew } from './modulationSlewState';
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
    const reverted = new Set<string>();
    const protectedTargets = new Set<string>();
    for (const mapping of mappings) {
        const device = trackStore.value?.tracks
            .find((track) => track.id === mapping.targetTrackId)
            ?.devices.find((candidate) => candidate.id === mapping.targetDeviceId);
        const linked = device && keptLinkedDeviceParameterValues(device, mapping.targetParamId);
        if (!linked) {
            continue;
        }
        for (const paramId of [mapping.targetParamId, ...Object.keys(linked)]) {
            protectedTargets.add(`${mapping.targetTrackId} ${mapping.targetDeviceId} ${paramId}`);
        }
    }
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
    for (const mapping of mappings) {
        const key = `${mapping.targetTrackId} ${mapping.targetDeviceId} ${mapping.targetParamId}`;
        if (reverted.has(key)) {
            continue;
        }
        const binding = resolveModulationBinding(mapping);
        if (!binding) {
            continue;
        }
        const targetOwner = resolveEligibleDeviceWriteTarget(mapping.targetDeviceId);
        if (targetOwner.status !== 'eligible' || targetOwner.trackId !== mapping.targetTrackId) {
            continue;
        }
        reverted.add(key);
        const linked = keptLinkedDeviceParameterValues(binding.device, mapping.targetParamId);
        let source: number | undefined;
        if (protectedTargets.has(key)) {
            const modulation = readActiveModulationValue(
                targetOwner.trackId,
                targetOwner.deviceId,
                mapping.targetParamId
            );
            source = readCompoundModulationRestore().readAutomation(
                targetOwner.trackId,
                targetOwner.deviceId,
                mapping.targetParamId
            );
            if (modulation !== undefined || (!linked && source !== undefined)) {
                continue;
            }
        }
        // A later mapping starts its slew from its new effective value.
        modulationParamSlew.delete(key);
        if (linked) {
            const port = readCompoundModulationRestore();
            const derived =
                source === undefined
                    ? undefined
                    : linkedDeviceParameterValues(binding.device.type, mapping.targetParamId, source);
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
            continue;
        }
        modulationDependenciesPort
            .read()
            .updateDeviceParam(targetOwner.trackId, targetOwner.deviceId, mapping.targetParamId, binding.baseValue);
    }
}
