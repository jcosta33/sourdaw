/**
 * Registry of async WASM device descriptors.
 *
 * Each descriptor encapsulates the full async load sequence for one plugin
 * (loading bypass, pending-params queue, WASM init, swap-in, side effects).
 * TrackNode.addDevice() resolves the right descriptor and calls create(),
 * eliminating the 10 type-guard branches.
 */

import { isDeviceReleaseAdmitted } from '#/infra/release/deviceReleaseAdmission';

import { bacteriaDescriptor, kneadDescriptor, proofChamberDescriptor } from './wasmDeviceDescriptors/creativeEffects';
import { crumbsDescriptor } from './wasmDeviceDescriptors/crumbs';
import {
    crustDescriptor,
    glutenDescriptor,
    grinderDescriptor,
    transientShaperDescriptor,
} from './wasmDeviceDescriptors/dynamicsDrive';
import { proofDescriptor, scoringDescriptor } from './wasmDeviceDescriptors/masteringAnalysis';
import {
    faustDescriptor,
    fermenterDescriptor,
    grandBouleDescriptor,
    toasterDescriptor,
} from './wasmDeviceDescriptors/noteSourceInstruments';
import { levainDescriptor } from './wasmDeviceDescriptors/samplers';
import { type WasmDeviceDescriptor } from './wasmDeviceDescriptorSupport';

export type { WasmDeviceCreateDeps, WasmDeviceDescriptor } from './wasmDeviceDescriptorSupport';

const WASM_DEVICE_DESCRIPTORS: WasmDeviceDescriptor[] = [
    transientShaperDescriptor,
    faustDescriptor,
    fermenterDescriptor,
    toasterDescriptor,
    levainDescriptor,
    crumbsDescriptor,
    proofChamberDescriptor,
    glutenDescriptor,
    crustDescriptor,
    bacteriaDescriptor,
    grinderDescriptor,
    proofDescriptor,
    scoringDescriptor,
    grandBouleDescriptor,
    kneadDescriptor,
];

export function findWasmDescriptor(
    deviceType: string,
    isFaustModule: (deviceType: string) => boolean
): WasmDeviceDescriptor | undefined {
    return WASM_DEVICE_DESCRIPTORS.find((descriptor) => descriptor.matches(deviceType, isFaustModule));
}

export function findReleasedWasmDescriptor(
    deviceType: string,
    isFaustModule: (deviceType: string) => boolean
): WasmDeviceDescriptor | undefined {
    if (!isDeviceReleaseAdmitted(deviceType)) {
        return undefined;
    }
    return findWasmDescriptor(deviceType, isFaustModule);
}
