import { trackStore } from '#/modules/Arrangement/stores';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { captureProjectTransitionAuthority } from '#/modules/Project/useCases';
import { createRafBatcher } from '#/utils/DOM/createRafBatcher';

import {
    cloneFermenterPatch,
    fermenterPatchesEqual,
    readFermenterPatchFromProjectDevice,
} from '../models/FermenterPatchState';
import { getFermenterState } from '../stores/fermenterStore';

import { applyFermenterMacroMapping } from './applyFermenterMacroMapping';
import { loadFermenterPatchWithAudio } from './fermenterParamBridge/loadFermenterPatchWithAudio';
import { mapFermenterPatchToDspPatch } from './fermenterParamBridge/mapFermenterPatchToDspPatch';
import { getFermenterDependencies } from './getFermenterDependencies';
import { readFermenterPatchOwner } from './readFermenterPatchOwner';

function captureFermenterMacroGestureSource(deviceId: string) {
    const authority = captureProjectTransitionAuthority();
    const project = captureProjectIdentity();
    function isSameProject(): boolean {
        return authority.isCurrent() && captureProjectIdentity() === project;
    }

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
    let durable = readFermenterPatchFromProjectDevice(device);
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
        if (currentDevice?.type !== 'fermenter' || !fermenterPatchesEqual(getFermenterState(deviceId).patch, base)) {
            return false;
        }
        const held = readFermenterPatchFromProjectDevice(currentDevice);
        // A release made just before this drag may still be on its way to the project. Its
        // arrival is expected; from then on those are the only project values that count.
        if (fermenterPatchesEqual(held, base)) {
            durable = base;
        }
        return fermenterPatchesEqual(held, durable);
    }

    function projectPatch() {
        return durable;
    }

    return { base, projectPatch, dependencies, target, isSameProject, isCurrent };
}

type MacroGestureSource = NonNullable<ReturnType<typeof captureFermenterMacroGestureSource>>;

/** Sends a held drag to the runtime alone, and takes it back when the drag ends unwritten. */
function createFermenterMacroGestureAudition(deviceId: string, source: MacroGestureSource) {
    const { base, dependencies, target, isSameProject, isCurrent } = source;
    let latest = base;
    let closed = false;
    let delivered: typeof base | null = null;
    const frames = createRafBatcher<typeof base>();

    function writeRuntime(patch: typeof base, trackId = target.trackId): void {
        if (dependencies.updateDevicePatch) {
            dependencies.updateDevicePatch(trackId, deviceId, mapFermenterPatchToDspPatch({ patch }));
            delivered = patch;
        }
    }

    function deliver(patch: typeof base): void {
        if (!closed && isCurrent()) {
            writeRuntime(patch);
        } else {
            cancel();
        }
    }

    function schedule(patch: typeof base): void {
        latest = patch;
        frames.schedule(deviceId, patch, (_key, value) => deliver(value));
    }

    // Project writes reach this while the drag is held. An earlier release landing also sends
    // its own values to the engine, so the preview is sent again after it.
    const stopWatching = trackStore.subscribe(() => {
        if (isCurrent() && latest !== base) {
            schedule(latest);
        }
    });

    function close(): void {
        closed = true;
        stopWatching();
        frames.cancel(deviceId);
    }

    function cancel(): void {
        if (closed) {
            return;
        }
        close();
        if (!delivered || !isSameProject()) {
            return;
        }
        // With nothing competing the engine returns to what the panel shows, which an
        // unlanded release has not yet given the project. A competing edit wins.
        if (isCurrent()) {
            writeRuntime(base);
            return;
        }
        // The preview must not outlast the drag, so whoever holds the device now gets the
        // patch the project holds for it: a moved track counts as a new holder.
        const current = dependencies.resolveEligibleDeviceWriteTarget(deviceId);
        if (current.status !== 'eligible') {
            return;
        }
        const track = trackStore.value?.tracks.find((candidate) => candidate.id === current.trackId);
        const device = track?.devices.find((candidate) => candidate.id === deviceId);
        if (!track?.frozen && device?.type === 'fermenter') {
            writeRuntime(readFermenterPatchFromProjectDevice(device), current.trackId);
        }
    }

    return {
        schedule,
        close,
        cancel,
        writeRuntime,
        isClosed: () => closed,
        latest: () => latest,
        delivered: () => delivered,
    };
}

/** A pointer gesture auditions only runtime values until its single write on release. */
export function beginFermenterMacroGesture(deviceId: string) {
    const source = captureFermenterMacroGestureSource(deviceId);
    if (!source) {
        return null;
    }
    const { base, projectPatch, isCurrent } = source;
    const audition = createFermenterMacroGestureAudition(deviceId, source);
    const { cancel } = audition;

    return {
        preview(x: number, y: number): boolean {
            if (audition.isClosed() || !isCurrent()) {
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
            audition.schedule(next);
            return true;
        },
        cancel,
        /** Hands the pair to the knobs' write route, which also restores store and sound if it is refused. */
        commit(): boolean {
            if (audition.isClosed() || !isCurrent()) {
                cancel();
                return false;
            }
            const latest = audition.latest();
            if (latest === base) {
                cancel();
                return true;
            }
            audition.close();
            // A no-op Command does not resend DSP state. A delivered preview
            // must still return to the final pointer sample before it settles.
            const delivered = audition.delivered();
            if (
                fermenterPatchesEqual(latest, projectPatch()) &&
                delivered &&
                !fermenterPatchesEqual(delivered, latest)
            ) {
                audition.writeRuntime(latest);
            }
            loadFermenterPatchWithAudio(deviceId, latest);
            return true;
        },
    };
}
