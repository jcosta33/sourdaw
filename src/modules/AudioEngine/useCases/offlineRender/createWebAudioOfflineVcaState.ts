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

function clampVcaGain(value: number): number {
    return Number.isFinite(value) && value >= 0 ? value : 1;
}

export function createWebAudioOfflineVcaState(trackStrips: ReadonlyMap<string, OfflineTrackStrip>) {
    const vcas = new Map<string, VcaRecord>();
    const stripMeta = new Map<string, StripMeta>();

    function syncStrip(trackId: string): void {
        const strip = trackStrips.get(trackId);
        const meta = stripMeta.get(trackId);
        if (!strip || !meta) {
            return;
        }
        const vca = meta.vcaId ? vcas.get(meta.vcaId) : undefined;
        strip.vcaGainNode.gain.value = vca ? clampVcaGain(vca.gain) : 1;
        strip.postFaderGain.gain.value = meta.honorMuted && (meta.muted || (vca?.muted ?? false)) ? 0 : 1;
    }

    function resolveInitialStrip(state: AudioGraphStripState): {
        vcaId: string | null;
        vcaMultiplier: number;
        effectiveMuted: boolean;
    } {
        const vcaId = state.vcaId ?? null;
        const vca = vcaId ? vcas.get(vcaId) : undefined;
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
        stripMeta.set(trackId, {
            vcaId: state.vcaId ?? null,
            muted: state.muted,
            honorMuted,
            soloed: state.soloed ?? false,
            soloSafe: state.soloSafe ?? false,
        });
    }

    function applyCommand(command: WebAudioOfflineVcaCommand): void {
        switch (command.kind) {
            case 'create-vca-track':
                vcas.set(command.vcaId, {
                    gain: clampVcaGain(command.gain ?? 1),
                    muted: command.muted ?? false,
                    soloed: command.soloed ?? false,
                });
                return;
            case 'remove-vca-track':
                vcas.delete(command.vcaId);
                for (const [trackId, meta] of stripMeta) {
                    if (meta.vcaId === command.vcaId) {
                        meta.vcaId = null;
                        syncStrip(trackId);
                    }
                }
                return;
            case 'set-vca-multiplier': {
                const vca = vcas.get(command.vcaId);
                if (!vca) {
                    return;
                }
                vca.gain = clampVcaGain(command.multiplier);
                for (const [trackId, meta] of stripMeta) {
                    if (meta.vcaId === command.vcaId) {
                        syncStrip(trackId);
                    }
                }
                return;
            }
            case 'set-vca-mute': {
                const vca = vcas.get(command.vcaId);
                if (!vca) {
                    return;
                }
                vca.muted = command.muted;
                for (const [trackId, meta] of stripMeta) {
                    if (meta.vcaId === command.vcaId) {
                        syncStrip(trackId);
                    }
                }
                return;
            }
            case 'set-vca-solo': {
                const vca = vcas.get(command.vcaId);
                if (vca) {
                    vca.soloed = command.soloed;
                }
                return;
            }
            case 'set-strip-vca-assignment': {
                const meta = stripMeta.get(command.trackId);
                if (meta) {
                    meta.vcaId = command.vcaId;
                    syncStrip(command.trackId);
                }
                return;
            }
            case 'set-strip-solo': {
                const meta = stripMeta.get(command.trackId);
                if (meta) {
                    meta.soloed = command.soloed;
                }
                return;
            }
            case 'set-strip-solo-safe': {
                const meta = stripMeta.get(command.trackId);
                if (meta) {
                    meta.soloSafe = command.soloSafe;
                }
                return;
            }
        }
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
        for (const [trackId, meta] of stripMeta) {
            if (meta.vcaId !== vcaId) {
                continue;
            }
            const strip = trackStrips.get(trackId);
            if (strip) {
                applyParamWrite(strip.vcaGainNode.gain, write, clampVcaGain);
            }
        }
    }

    return { resolveInitialStrip, registerStrip, applyCommand, applyFaderWrite };
}
