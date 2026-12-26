import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';

import { keptLinkedDeviceParameterValues } from '#/modules/Arrangement/useCases';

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
        if (!linked) continue;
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
        if (protectedTargets.has(key)) {
            const modulation = readActiveModulationValue(
                targetOwner.trackId,
                targetOwner.deviceId,
                mapping.targetParamId
            );
            const automation = readCompoundModulationRestore().readAutomation(
                targetOwner.trackId,
                targetOwner.deviceId,
                mapping.targetParamId
            );
            if (modulation !== undefined || automation !== undefined) continue;
        }
        // Drop the slew slot so a future re-add of this destination seeds fresh
        // at its new target rather than ramping from this now-stale value.
        modulationParamSlew.delete(key);
        const linked = keptLinkedDeviceParameterValues(binding.device, mapping.targetParamId);
        if (linked) {
            const port = readCompoundModulationRestore();
            const values: [string, number][] = [[mapping.targetParamId, binding.baseValue]];
            for (const [paramId, entry] of Object.entries(linked)) {
                const value =
                    readActiveModulationValue(targetOwner.trackId, targetOwner.deviceId, paramId) ??
                    port.readAutomation(targetOwner.trackId, targetOwner.deviceId, paramId) ??
                    entry.value;
                if (value !== null) values.push([paramId, value]);
            }
            port.write(targetOwner.trackId, targetOwner.deviceId, values);
            continue;
        }
        modulationDependenciesPort
            .read()
            .updateDeviceParam(targetOwner.trackId, targetOwner.deviceId, mapping.targetParamId, binding.baseValue);
    }
}
