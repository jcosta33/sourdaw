import { trackStore } from '#/modules/Arrangement/stores';
import { captureProjectTransitionAuthority } from '#/modules/Project/useCases';
import { createRafBatcher } from '#/utils/DOM/createRafBatcher';

import {
    cloneFermenterPatch,
    fermenterPatchesEqual,
    readFermenterPatchFromProjectDevice,
} from '../models/FermenterPatchState';
import { getFermenterState } from '../stores/fermenterStore';

import { applyFermenterMacroMapping } from './applyFermenterMacroMapping';
import { commitFermenterPatch } from './commitFermenterPatch';
import { mapFermenterPatchToDspPatch } from './fermenterParamBridge/mapFermenterPatchToDspPatch';
import { getFermenterDependencies } from './getFermenterDependencies';
import { readFermenterPatchOwner } from './readFermenterPatchOwner';

function captureFermenterMacroGestureSource(deviceId: string) {
    const authority = captureProjectTransitionAuthority();
    const owner = readFermenterPatchOwner(deviceId);
    const dependencies = getFermenterDependencies();
    const target = dependencies.resolveEligibleDeviceWriteTarget(deviceId);
    if (!owner || !authority.isCurrent() || target.status !== 'eligible') {
        return null;
    }
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === target.trackId);
    const device = track?.devices.find((candidate) => candidate.id === deviceId);
    if (track?.frozen || device?.type !== 'fermenter') {
        return null;
    }
    const durable = readFermenterPatchFromProjectDevice(device);
    const base = cloneFermenterPatch(getFermenterState(deviceId).patch);
    function ownsDevice(): boolean {
        const currentTarget = dependencies.resolveEligibleDeviceWriteTarget(deviceId);
        const currentTrack = trackStore.value?.tracks.find((candidate) => candidate.id === target.trackId);
        return (
            authority.isCurrent() &&
            readFermenterPatchOwner(deviceId) === owner &&
            currentTarget.status === 'eligible' &&
            currentTarget.trackId === target.trackId &&
            currentTrack?.frozen !== true
        );
    }

    function isCurrent(): boolean {
        if (!ownsDevice()) {
            return false;
        }
        const currentDevice = trackStore.value?.tracks
            .find((candidate) => candidate.id === target.trackId)
            ?.devices.find((candidate) => candidate.id === deviceId);
        return (
            currentDevice?.type === 'fermenter' &&
            fermenterPatchesEqual(readFermenterPatchFromProjectDevice(currentDevice), durable) &&
            fermenterPatchesEqual(getFermenterState(deviceId).patch, base)
        );
    }

    return { base, durable, dependencies, target, ownsDevice, isCurrent };
}

/** A pointer gesture auditions only runtime values until its single history commit. */
export function beginFermenterMacroGesture(deviceId: string) {
    const source = captureFermenterMacroGestureSource(deviceId);
    if (!source) {
        return null;
    }
    const { base, durable, dependencies, target, ownsDevice, isCurrent } = source;
    let latest = base;
    let closed = false;
    let delivered: typeof base | null = null;
    const frames = createRafBatcher<typeof base>();

    function writeRuntime(patch: typeof base): void {
        if (dependencies.updateDevicePatch) {
            dependencies.updateDevicePatch(target.trackId, deviceId, mapFermenterPatchToDspPatch({ patch }));
            delivered = patch;
        }
    }

    function cancel(): void {
        if (closed) {
            return;
        }
        closed = true;
        frames.cancel(deviceId);
        // A competing edit wins. Restore runtime values from current project
        // truth, and never send a restore to a replacement or frozen owner.
        if (delivered && ownsDevice()) {
            const currentDevice = trackStore.value?.tracks
                .find((candidate) => candidate.id === target.trackId)
                ?.devices.find((candidate) => candidate.id === deviceId);
            if (currentDevice?.type === 'fermenter') {
                writeRuntime(readFermenterPatchFromProjectDevice(currentDevice));
            }
        }
    }

    return {
        preview(x: number, y: number): boolean {
            if (closed || !isCurrent()) {
                cancel();
                return false;
            }
            // Applying a macro at the value it already holds still moves its targets, so a
            // pair back where the drag started is the starting patch, not a fresh mapping of it.
            let next = base;
            if (x !== base.macros[0] || y !== base.macros[1]) {
                next = applyFermenterMacroMapping({
                    patch: applyFermenterMacroMapping({ patch: base, index: 0, value: x }),
                    index: 1,
                    value: y,
                });
            }
            latest = next;
            frames.schedule(deviceId, next, (_key, value) => {
                if (!closed && isCurrent()) {
                    writeRuntime(value);
                } else {
                    cancel();
                }
            });
            return true;
        },
        cancel,
        async commit(beforeCommit?: (patch: typeof base) => void): Promise<boolean> {
            if (closed || !isCurrent()) {
                cancel();
                return false;
            }
            if (latest === base) {
                cancel();
                return true;
            }
            closed = true;
            frames.cancel(deviceId);
            // A no-op Command does not resend DSP state. A delivered preview
            // must still return to the final pointer sample before it settles.
            if (fermenterPatchesEqual(latest, durable) && delivered && !fermenterPatchesEqual(delivered, latest)) {
                writeRuntime(latest);
            }
            if (!fermenterPatchesEqual(latest, durable)) {
                beforeCommit?.(cloneFermenterPatch(latest));
            }
            const committed = await commitFermenterPatch({
                deviceId,
                patch: latest,
                label: 'Change Fermenter macro pad',
            });
            if (!committed && isCurrent()) {
                writeRuntime(base);
            }
            return committed;
        },
    };
}
