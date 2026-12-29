import { type Store } from '#/infra/store/types';
import { trackStore } from '#/modules/Arrangement/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { createDefaultGrandBouleConfig } from '../../models/GrandBouleConfig';
import { type GrandBouleEngineHandle } from '../../repositories/grandBouleEngineHandle';
import { type GrandBouleState } from '../../stores/grandBouleStore';
import { normalizeGrandBoulePersistedParamValue } from '../normalizeGrandBoulePersistedParamValue';

/**
 * The Grand Boule config knobs that ride `Device.parameterValues`.
 *
 * Each name is simultaneously the `GRAND_BOULE_DESCRIPTOR` parameter id, the
 * `GrandBouleConfig` field, and the key `PARAM_MAP` translates to the engine's
 * snake_case. The alignment is deliberate and checked from several sides rather
 * than by a single test: the descriptor's parameter ids must be in this list
 * and round-trip through persistence, the translated name must reach an engine
 * parameter, and the types tie the list to the config fields.
 *
 * The remaining knobs on the panel — Stretch, Bite, Velocity Curve, Morph —
 * declare no descriptor parameter, so they do not ride `Device.parameterValues`.
 */
export const GRAND_BOULE_PERSISTED_PARAM_IDS = [
    'masterGain',
    'soundboardSend',
    'sympatheticSend',
    'lidPosition',
    'micPosition',
] as const;

export type GrandBoulePersistedParamId = (typeof GRAND_BOULE_PERSISTED_PARAM_IDS)[number];

function reconcileGrandBouleParam(input: {
    deviceId: string;
    engine: GrandBouleEngineHandle;
    optimisticValue: number;
    paramId: GrandBoulePersistedParamId;
    store: Store<GrandBouleState>;
}): void {
    const device = trackStore.value?.tracks
        .flatMap((track) => track.devices)
        .find((candidate) => candidate.id === input.deviceId);
    const authoritativeValue = normalizeGrandBoulePersistedParamValue({
        defaultValue: createDefaultGrandBouleConfig()[input.paramId],
        paramId: input.paramId,
        value: device?.parameterValues[input.paramId],
    });
    const state = input.store.value;
    if (state !== null && state.config[input.paramId] !== authoritativeValue) {
        input.store.set({
            ...state,
            config: { ...state.config, [input.paramId]: authoritativeValue },
        });
    }
    if (authoritativeValue !== input.optimisticValue) {
        input.engine.setParam({ name: input.paramId, value: authoritativeValue });
    }
}

type DispatchGrandBouleParamInput = {
    /** Device id — the address project truth and the undo entry are keyed by. */
    deviceId: string;
    paramId: GrandBoulePersistedParamId;
    /** Already clamped by the caller to the range that parameter declares. */
    value: number;
    engine: GrandBouleEngineHandle;
    store: Store<GrandBouleState>;
    isTransient: boolean;
};

/**
 * Land one persisted Grand Boule control, splitting the gesture from its commit.
 *
 * A drag is one edit, not ninety: a knob sweep emits `onChange(value, true)` on
 * every pointer-move that crosses a step and once more with `false` on release.
 * The transient half previews on the engine and writes the session store so the
 * controlled knob tracks the pointer; the commit half dispatches one
 * `setDeviceParameter` through `executeUserAppAction`, which puts the move inside
 * an Automerge transaction and on the undo stack, then reconciles the session and
 * preview engine on success, refusal, or conflict.
 *
 * The commit half does **not** also call `engine.setParam`. `setDeviceParameter`
 * calls `updateDeviceParam`, which reaches the same worklet controls through
 * `TrackNode.updateParam`; pushing twice would be one redundant message per gesture
 * and, worse, two places that could disagree about the clamped value that actually
 * landed.
 */
export function dispatchGrandBouleParam({
    deviceId,
    paramId,
    value,
    engine,
    store,
    isTransient,
}: DispatchGrandBouleParamInput): void {
    const state = store.value;
    if (state === null) {
        return;
    }

    if (isTransient) {
        store.set({
            ...state,
            config: { ...state.config, [paramId]: value },
        });
        // camelCase on purpose: `PARAM_MAP` translates it to the engine's
        // snake_case, so the descriptor id is the only spelling any caller needs.
        engine.setParam({ name: paramId, value });
        return;
    }

    void executeUserAppAction({
        type: 'setDeviceParameter',
        payload: { deviceId, paramId, value },
    }).then(
        () => {
            reconcileGrandBouleParam({ deviceId, engine, optimisticValue: value, paramId, store });
            return undefined;
        },
        () => {
            reconcileGrandBouleParam({ deviceId, engine, optimisticValue: value, paramId, store });
            return undefined;
        }
    );
}
