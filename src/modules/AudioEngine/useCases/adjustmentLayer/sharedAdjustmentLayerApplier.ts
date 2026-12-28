import { trackStore } from '#/modules/Arrangement/stores';
import { PAN_SCALE_MAX } from '#/utils/audioLevelLaw';

import { adjustmentApplicationStore } from '../../stores/adjustmentApplicationStore';
import { type AppliedLayerRecord } from '../../stores/adjustmentApplicationStore';
import { readAudioEngine } from '../engineAccess/readAudioEngine';

import {
    createAdjustmentLayerApplier,
    type CreateAdjustmentLayerApplierOutput,
    type TrackGainPanApplier,
} from './adjustmentLayerApplier';
import { sharedAdjustmentLayerApplierState } from './sharedAdjustmentLayerApplierState';

import type { AdjustmentLayerTickInput } from '../../models/AudioEngineState';

/**
 * Singleton applier wired to the real audio engine + arrangement store.
 *
 * Scope of the MVP wiring:
 *  - `volume` layers multiply the underlying postFaderGain via the engine's
 *    `setTrackGain` method. Because `setTrackGain` normally reflects the user
 *    fader position, the override is applied as `fader * layerGain` and rolled
 *    back on clear. This is a best-effort approximation of a bus insert and is
 *    documented in the spec's "known limitations".
 *  - `pan` layers follow the same pattern on the pan axis.
 *  - Other effect types (eq/compressor/reverb/delay/saturation/filter/width)
 *    are recorded to `adjustmentApplicationStore` so UI and tests can observe
 *    the active stack. Inline DSP insertion is deferred (see spec §M2).
 */

type ApplierSingleton = NonNullable<typeof sharedAdjustmentLayerApplierState.singleton>;

function composeGain(gain: number, overrides: ReadonlyMap<string, number> | undefined): number {
    let combined = gain;
    if (overrides) {
        for (const multiplier of overrides.values()) {
            combined *= multiplier;
        }
    }
    return combined;
}

function composePan(pan: number, overrides: ReadonlyMap<string, number> | undefined): number {
    if (!overrides) {
        return pan;
    }

    let sum = 0;
    for (const offset of overrides.values()) {
        sum += offset;
    }
    return Math.max(-PAN_SCALE_MAX, Math.min(PAN_SCALE_MAX, pan + sum * PAN_SCALE_MAX));
}

export function projectTrackGainWithAdjustmentLayers(trackId: string, gain: number): number {
    return composeGain(gain, sharedAdjustmentLayerApplierState.singleton?.gainOverridesByTrack.get(trackId));
}

export function projectTrackPanWithAdjustmentLayers(trackId: string, pan: number): number {
    return composePan(pan, sharedAdjustmentLayerApplierState.singleton?.panOverridesByTrack.get(trackId));
}

function buildSingleton(): ApplierSingleton {
    const userGainByTrack = new Map<string, number>();
    const userPanByTrack = new Map<string, number>();
    const gainOverridesByTrack = new Map<string, Map<string, number>>();
    const panOverridesByTrack = new Map<string, Map<string, number>>();
    const batchAppliedRecords: AppliedLayerRecord[] = [];

    // Watch trackStore for user fader/pan moves while a layer is active.
    // The applier writes engine-side gains via `readAudioEngine().setTrackGain` but
    // never mutates `trackStore` itself, so any change to `track.gain`/`track.pan`
    // observed through the store reflects a user action. Evict the cached base
    // for that track so the next composition reads the user's new value.
    const trackStoreUnsubscribe = trackStore.subscribe(() => {
        const tracks = trackStore.value?.tracks;
        if (!tracks) {
            return;
        }
        for (const track of tracks) {
            const cachedGain = userGainByTrack.get(track.id);
            if (cachedGain !== undefined && cachedGain !== track.gain) {
                userGainByTrack.delete(track.id);
                if (gainOverridesByTrack.has(track.id)) {
                    readAudioEngine().setTrackGain(track.id, composedGain(track.id));
                }
            }
            const cachedPan = userPanByTrack.get(track.id);
            if (cachedPan !== undefined && cachedPan !== track.pan) {
                userPanByTrack.delete(track.id);
                if (panOverridesByTrack.has(track.id)) {
                    readAudioEngine().setTrackPan(track.id, composedPan(track.id));
                }
            }
        }
    });

    const rememberUserGain = (trackId: string): number => {
        const existing = userGainByTrack.get(trackId);
        if (existing !== undefined) {
            return existing;
        }
        const track = trackStore.value?.tracks.find((t) => t.id === trackId);
        const gain = track?.gain ?? 1;
        userGainByTrack.set(trackId, gain);
        return gain;
    };

    const rememberUserPan = (trackId: string): number => {
        const existing = userPanByTrack.get(trackId);
        if (existing !== undefined) {
            return existing;
        }
        const track = trackStore.value?.tracks.find((t) => t.id === trackId);
        const pan = track?.pan ?? 0;
        userPanByTrack.set(trackId, pan);
        return pan;
    };

    const composedGain = (trackId: string): number =>
        composeGain(rememberUserGain(trackId), gainOverridesByTrack.get(trackId));

    const composedPan = (trackId: string): number =>
        composePan(rememberUserPan(trackId), panOverridesByTrack.get(trackId));

    const gainPanApplier: TrackGainPanApplier = {
        setGainOverride: (trackId, layerId, gainLinear) => {
            let overrides = gainOverridesByTrack.get(trackId);
            if (!overrides) {
                overrides = new Map();
                gainOverridesByTrack.set(trackId, overrides);
            }
            overrides.set(layerId, gainLinear);
            readAudioEngine().setTrackGain(trackId, composedGain(trackId));
        },
        clearGainOverride: (trackId, layerId) => {
            const overrides = gainOverridesByTrack.get(trackId);
            if (overrides) {
                overrides.delete(layerId);
                if (overrides.size === 0) {
                    gainOverridesByTrack.delete(trackId);
                }
            }
            const base = rememberUserGain(trackId);
            if (!gainOverridesByTrack.has(trackId)) {
                readAudioEngine().setTrackGain(trackId, base);
                userGainByTrack.delete(trackId);
                return;
            }
            readAudioEngine().setTrackGain(trackId, composedGain(trackId));
        },
        setPanOverride: (trackId, layerId, pan) => {
            let overrides = panOverridesByTrack.get(trackId);
            if (!overrides) {
                overrides = new Map();
                panOverridesByTrack.set(trackId, overrides);
            }
            overrides.set(layerId, pan);
            readAudioEngine().setTrackPan(trackId, composedPan(trackId));
        },
        clearPanOverride: (trackId, layerId) => {
            const overrides = panOverridesByTrack.get(trackId);
            if (overrides) {
                overrides.delete(layerId);
                if (overrides.size === 0) {
                    panOverridesByTrack.delete(trackId);
                }
            }
            const base = rememberUserPan(trackId);
            if (!panOverridesByTrack.has(trackId)) {
                readAudioEngine().setTrackPan(trackId, base);
                userPanByTrack.delete(trackId);
                return;
            }
            readAudioEngine().setTrackPan(trackId, composedPan(trackId));
        },
    };

    const inner = createAdjustmentLayerApplier({
        gainPanApplier,
        getAllTrackIds: () => (trackStore.value?.tracks ?? []).map((t) => t.id),
        onApplied: (record) => {
            batchAppliedRecords.push(record);
        },
    });

    return {
        inner,
        userGainByTrack,
        userPanByTrack,
        gainOverridesByTrack,
        panOverridesByTrack,
        batchAppliedRecords,
        trackStoreUnsubscribe,
    };
}

function ensureSingleton(): ApplierSingleton {
    if (!sharedAdjustmentLayerApplierState.singleton) {
        sharedAdjustmentLayerApplierState.singleton = buildSingleton();
    }
    return sharedAdjustmentLayerApplierState.singleton;
}

function toEngineTick(records: AppliedLayerRecord[]): AdjustmentLayerTickInput[] {
    const inputs: AdjustmentLayerTickInput[] = [];
    for (const rec of records) {
        if (rec.effectType === 'volume' || rec.effectType === 'pan') {
            continue;
        }
        inputs.push({
            trackId: rec.trackId,
            layerId: rec.layerId,
            effectType: rec.effectType,
            parameters: rec.parameters,
            blend: rec.blend,
        });
    }
    return inputs;
}

export function getSharedAdjustmentLayerApplier(): CreateAdjustmentLayerApplierOutput {
    const holder = ensureSingleton();
    return {
        applyLayers: (args) => {
            holder.batchAppliedRecords.length = 0;
            const result = holder.inner.applyLayers(args);
            adjustmentApplicationStore.set({ applied: holder.batchAppliedRecords.slice() });
            readAudioEngine().applyAdjustmentLayerTick?.(toEngineTick(result));
            return result;
        },
        reset: () => {
            holder.inner.reset();
            holder.userGainByTrack.clear();
            holder.userPanByTrack.clear();
            holder.gainOverridesByTrack.clear();
            holder.panOverridesByTrack.clear();
            holder.batchAppliedRecords.length = 0;
            adjustmentApplicationStore.set({ applied: [] });
            readAudioEngine().resetAdjustmentLayers?.();
        },
    };
}
