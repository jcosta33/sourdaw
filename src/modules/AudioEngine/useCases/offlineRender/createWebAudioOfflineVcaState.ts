import {
    type AudioGraphCommand,
    type AudioGraphParameterWrite,
    type AudioGraphRouteTarget,
    type AudioGraphStripState,
} from '../../models/AudioGraphBackend';

import { type OfflineTrackStrip } from './types';

/**
 * Offline mirror of VCA gain, mute, assignment, and solo-gate state.
 *
 * When `soloGateAuthoritative` is set on a strip by the shared solo planner,
 * its explicit `soloGated` value is used as-is; otherwise the solo gate is
 * derived from `soloed`, `soloSafe`, VCA solo, and output routing, matching
 * the native graph.
 */
type VcaRecord = { gain: number; muted: boolean; soloed: boolean };
type StripMeta = {
    vcaId: string | null;
    muted: boolean;
    honorMuted: boolean;
    explicitSoloGated: boolean;
    soloGateAuthoritative: boolean;
    soloed: boolean;
    soloSafe: boolean;
};

export type WebAudioOfflineVcaCommand = Extract<
    AudioGraphCommand,
    {
        kind:
            | 'create-vca-track'
            | 'remove-vca-track'
            | 'set-vca-multiplier'
            | 'set-vca-mute'
            | 'set-vca-solo'
            | 'set-strip-vca-assignment'
            | 'set-strip-solo'
            | 'set-strip-solo-safe';
    }
>;

type VcaStateStore = Readonly<{
    trackStrips: ReadonlyMap<string, OfflineTrackStrip>;
    vcas: Map<string, VcaRecord>;
    stripMeta: Map<string, StripMeta>;
    outputTargets: Map<string, string | null>;
}>;

function clampVcaGain(value: number): number {
    return Number.isFinite(value) && value >= 0 ? value : 1;
}

function syncStripMute(store: VcaStateStore, trackId: string): void {
    const strip = store.trackStrips.get(trackId);
    const meta = store.stripMeta.get(trackId);
    if (!strip || !meta) {
        return;
    }
    const vca = meta.vcaId ? store.vcas.get(meta.vcaId) : undefined;
    strip.postFaderGain.gain.value = meta.honorMuted && (meta.muted || (vca?.muted ?? false)) ? 0 : 1;
}

function syncStripGain(store: VcaStateStore, trackId: string): void {
    const strip = store.trackStrips.get(trackId);
    const meta = store.stripMeta.get(trackId);
    if (!strip || !meta) {
        return;
    }
    const vca = meta.vcaId ? store.vcas.get(meta.vcaId) : undefined;
    strip.vcaGainNode.gain.value = vca ? clampVcaGain(vca.gain) : 1;
}

function hasActiveSolo(store: VcaStateStore): boolean {
    const assignedVcaIds = new Set<string>();
    for (const meta of store.stripMeta.values()) {
        if (meta.soloed) {
            return true;
        }
        if (meta.vcaId) {
            assignedVcaIds.add(meta.vcaId);
        }
    }
    for (const [vcaId, vca] of store.vcas) {
        if (vca.soloed && assignedVcaIds.has(vcaId)) {
            return true;
        }
    }
    return false;
}

function isStripEffectivelySoloed(store: VcaStateStore, trackId: string): boolean {
    const meta = store.stripMeta.get(trackId);
    if (!meta) {
        return false;
    }
    return meta.soloed || Boolean(meta.vcaId && store.vcas.get(meta.vcaId)?.soloed);
}

function isRoutedToEffectivelySoloed(store: VcaStateStore, trackId: string): boolean {
    const visited = new Set<string>([trackId]);
    let current = store.outputTargets.get(trackId) ?? null;
    while (current !== null && !visited.has(current)) {
        visited.add(current);
        if (isStripEffectivelySoloed(store, current)) {
            return true;
        }
        current = store.outputTargets.get(current) ?? null;
    }
    return false;
}

function syncSoloGates(store: VcaStateStore): void {
    const anySolo = hasActiveSolo(store);
    for (const [trackId, meta] of store.stripMeta) {
        const strip = store.trackStrips.get(trackId);
        if (!strip) {
            continue;
        }
        let soloGated: boolean;
        if (meta.soloGateAuthoritative) {
            soloGated = meta.explicitSoloGated;
        } else {
            const soloed = isStripEffectivelySoloed(store, trackId) || isRoutedToEffectivelySoloed(store, trackId);
            soloGated = meta.explicitSoloGated || (anySolo && !meta.soloSafe && !soloed);
        }
        strip.preFaderTap.gain.value = soloGated ? 0 : 1;
    }
}

function syncVcaMembers(
    store: VcaStateStore,
    vcaId: string,
    mode: 'gain' | 'mute' | 'all',
    clearAssignment = false
): void {
    for (const [trackId, meta] of store.stripMeta) {
        if (meta.vcaId !== vcaId) {
            continue;
        }
        if (clearAssignment) {
            meta.vcaId = null;
        }
        if (mode === 'gain' || mode === 'all') {
            syncStripGain(store, trackId);
        }
        if (mode === 'mute' || mode === 'all') {
            syncStripMute(store, trackId);
        }
    }
}

function applyStripVcaCommand(
    store: VcaStateStore,
    command: Extract<
        WebAudioOfflineVcaCommand,
        { kind: 'set-strip-vca-assignment' | 'set-strip-solo' | 'set-strip-solo-safe' }
    >
): void {
    const meta = store.stripMeta.get(command.trackId);
    if (!meta) {
        return;
    }
    if (command.kind === 'set-strip-vca-assignment') {
        meta.vcaId = command.vcaId;
        syncStripGain(store, command.trackId);
        syncStripMute(store, command.trackId);
        syncSoloGates(store);
        return;
    }
    if (command.kind === 'set-strip-solo') {
        meta.soloed = command.soloed;
        syncSoloGates(store);
        return;
    }
    meta.soloSafe = command.soloSafe;
    syncSoloGates(store);
}

function applyVcaLifecycleCommand(
    store: VcaStateStore,
    command: Extract<WebAudioOfflineVcaCommand, { kind: 'create-vca-track' | 'remove-vca-track' }>
): void {
    if (command.kind === 'create-vca-track') {
        const existed = store.vcas.has(command.vcaId);
        store.vcas.set(command.vcaId, {
            gain: clampVcaGain(command.gain ?? 1),
            muted: command.muted ?? false,
            soloed: command.soloed ?? false,
        });
        if (existed) {
            syncVcaMembers(store, command.vcaId, 'all');
        }
        syncSoloGates(store);
        return;
    }
    store.vcas.delete(command.vcaId);
    syncVcaMembers(store, command.vcaId, 'all', true);
    syncSoloGates(store);
}

function applyVcaCommand(store: VcaStateStore, command: WebAudioOfflineVcaCommand): void {
    if (
        command.kind === 'set-strip-vca-assignment' ||
        command.kind === 'set-strip-solo' ||
        command.kind === 'set-strip-solo-safe'
    ) {
        applyStripVcaCommand(store, command);
        return;
    }
    if (command.kind === 'create-vca-track' || command.kind === 'remove-vca-track') {
        applyVcaLifecycleCommand(store, command);
        return;
    }
    const vca = store.vcas.get(command.vcaId);
    if (!vca) {
        return;
    }
    if (command.kind === 'set-vca-multiplier') {
        vca.gain = clampVcaGain(command.multiplier);
        syncVcaMembers(store, command.vcaId, 'gain');
        return;
    }
    if (command.kind === 'set-vca-mute') {
        vca.muted = command.muted;
        syncVcaMembers(store, command.vcaId, 'mute');
        return;
    }
    vca.soloed = command.soloed;
    syncSoloGates(store);
}

export function createWebAudioOfflineVcaState(trackStrips: ReadonlyMap<string, OfflineTrackStrip>) {
    const store: VcaStateStore = {
        trackStrips,
        vcas: new Map<string, VcaRecord>(),
        stripMeta: new Map<string, StripMeta>(),
        outputTargets: new Map<string, string | null>(),
    };

    function resolveInitialStrip(state: AudioGraphStripState): {
        vcaId: string | null;
        vcaMultiplier: number;
        effectiveMuted: boolean;
    } {
        const vcaId = state.vcaId ?? null;
        const vca = vcaId ? store.vcas.get(vcaId) : undefined;
        let vcaMultiplier = state.vcaMultiplier;
        if (vcaId) {
            vcaMultiplier = vca ? vca.gain : 1;
        }
        return {
            vcaId,
            vcaMultiplier,
            effectiveMuted: state.muted || (vca?.muted ?? false),
        };
    }

    function registerStrip(trackId: string, state: AudioGraphStripState, honorMuted: boolean): void {
        store.stripMeta.set(trackId, {
            vcaId: state.vcaId ?? null,
            muted: state.muted,
            honorMuted,
            explicitSoloGated: state.soloGated,
            soloGateAuthoritative: state.soloGateAuthoritative ?? false,
            soloed: state.soloed ?? false,
            soloSafe: state.soloSafe ?? false,
        });
        syncSoloGates(store);
    }

    function applyFaderWrite(
        vcaId: string,
        write: AudioGraphParameterWrite,
        applyParamWrite: (
            param: AudioParam,
            write: AudioGraphParameterWrite,
            toNodeValue: (value: number) => number
        ) => void
    ): void {
        for (const [trackId, meta] of store.stripMeta) {
            if (meta.vcaId !== vcaId) {
                continue;
            }
            const strip = store.trackStrips.get(trackId);
            if (strip) {
                applyParamWrite(strip.vcaGainNode.gain, write, clampVcaGain);
            }
        }
    }

    function setTrackOutput(trackId: string, target: AudioGraphRouteTarget): void {
        if (target.kind === 'bus') {
            store.outputTargets.set(trackId, target.busId);
        } else if (target.kind === 'track') {
            store.outputTargets.set(trackId, target.trackId);
        } else {
            store.outputTargets.set(trackId, null);
        }
        syncSoloGates(store);
    }

    return {
        resolveInitialStrip,
        registerStrip,
        setTrackOutput,
        applyCommand: (command: WebAudioOfflineVcaCommand) => applyVcaCommand(store, command),
        applyFaderWrite,
    };
}
