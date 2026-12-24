import {
    type AudioGraphCommand,
    type AudioGraphParameterWrite,
    type AudioGraphStripState,
} from '../../models/AudioGraphBackend';

import { type OfflineTrackStrip } from './types';

type VcaRecord = { gain: number; muted: boolean; soloed: boolean };
type StripMeta = {
    vcaId: string | null;
    muted: boolean;
    honorMuted: boolean;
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
}>;

function clampVcaGain(value: number): number {
    return Number.isFinite(value) && value >= 0 ? value : 1;
}

function syncStrip(store: VcaStateStore, trackId: string): void {
    const strip = store.trackStrips.get(trackId);
    const meta = store.stripMeta.get(trackId);
    if (!strip || !meta) {
        return;
    }
    const vca = meta.vcaId ? store.vcas.get(meta.vcaId) : undefined;
    strip.vcaGainNode.gain.value = vca ? clampVcaGain(vca.gain) : 1;
    strip.postFaderGain.gain.value = meta.honorMuted && (meta.muted || (vca?.muted ?? false)) ? 0 : 1;
}

function syncVcaMembers(store: VcaStateStore, vcaId: string, clearAssignment = false): void {
    for (const [trackId, meta] of store.stripMeta) {
        if (meta.vcaId !== vcaId) {
            continue;
        }
        if (clearAssignment) {
            meta.vcaId = null;
        }
        syncStrip(store, trackId);
    }
}

function applyVcaCommand(store: VcaStateStore, command: WebAudioOfflineVcaCommand): void {
    switch (command.kind) {
        case 'create-vca-track':
            store.vcas.set(command.vcaId, {
                gain: clampVcaGain(command.gain ?? 1),
                muted: command.muted ?? false,
                soloed: command.soloed ?? false,
            });
            return;
        case 'remove-vca-track':
            store.vcas.delete(command.vcaId);
            syncVcaMembers(store, command.vcaId, true);
            return;
        case 'set-vca-multiplier': {
            const vca = store.vcas.get(command.vcaId);
            if (vca) {
                vca.gain = clampVcaGain(command.multiplier);
                syncVcaMembers(store, command.vcaId);
            }
            return;
        }
        case 'set-vca-mute': {
            const vca = store.vcas.get(command.vcaId);
            if (vca) {
                vca.muted = command.muted;
                syncVcaMembers(store, command.vcaId);
            }
            return;
        }
        case 'set-vca-solo': {
            const vca = store.vcas.get(command.vcaId);
            if (vca) {
                vca.soloed = command.soloed;
            }
            return;
        }
        case 'set-strip-vca-assignment': {
            const meta = store.stripMeta.get(command.trackId);
            if (meta) {
                meta.vcaId = command.vcaId;
                syncStrip(store, command.trackId);
            }
            return;
        }
        case 'set-strip-solo': {
            const meta = store.stripMeta.get(command.trackId);
            if (meta) {
                meta.soloed = command.soloed;
            }
            return;
        }
        case 'set-strip-solo-safe': {
            const meta = store.stripMeta.get(command.trackId);
            if (meta) {
                meta.soloSafe = command.soloSafe;
            }
            return;
        }
    }
}

export function createWebAudioOfflineVcaState(trackStrips: ReadonlyMap<string, OfflineTrackStrip>) {
    const store: VcaStateStore = {
        trackStrips,
        vcas: new Map<string, VcaRecord>(),
        stripMeta: new Map<string, StripMeta>(),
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
            soloed: state.soloed ?? false,
            soloSafe: state.soloSafe ?? false,
        });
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

    return {
        resolveInitialStrip,
        registerStrip,
        applyCommand: (command: WebAudioOfflineVcaCommand) => applyVcaCommand(store, command),
        applyFaderWrite,
    };
}
