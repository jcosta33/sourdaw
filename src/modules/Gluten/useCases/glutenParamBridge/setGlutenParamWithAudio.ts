import { planStoredLinkedParameterWrites } from '#/modules/Arrangement/useCases';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { type GlutenPatch } from '../../models/GlutenPatch';
import { setGlutenParam } from '../../stores/glutenStore';

import { createFlushHandlers } from './createFlushHandlers';
import { bridgeDeps, encodeGlutenValue, paramBatcher } from './helpers';
import { savedGlutenValue } from './savedGlutenValue';

const { previewParam } = createFlushHandlers(bridgeDeps);

/** Commits from the panel not yet saved or refused, counted per device and parameter. */
const commitsUnderWay = new Map<string, number>();

function trackCommit(compositeKey: string, commit: Promise<void>): void {
    commitsUnderWay.set(compositeKey, (commitsUnderWay.get(compositeKey) ?? 0) + 1);
    // `finally` settles the count either way and leaves a failure to surface as before.
    void commit.finally(() => {
        const remaining = (commitsUnderWay.get(compositeKey) ?? 1) - 1;
        if (remaining > 0) {
            commitsUnderWay.set(compositeKey, remaining);
            return;
        }
        commitsUnderWay.delete(compositeKey);
    });
}

/**
 * Move one Gluten parameter, splitting the gesture from its commit.
 *
 * **A drag is one edit, not ninety.** `RotaryKnob` calls `onChange(value, true)`
 * on every pointer-move that crosses a step (`RotaryKnob.tsx:305`) and once more
 * with `false` on release (`:189`). Until now every one of those went to
 * `persistDeviceParam`, which writes `trackStore` directly — outside
 * `executeAppAction`, so the whole sweep produced no undo entry at all while
 * still writing project truth once per animation frame.
 *
 * The transient half now drives only the engine, through the same rAF batcher as
 * before, so the compressor still responds under the user's thumb and project
 * truth is untouched. The commit half dispatches `setDeviceParameter` through
 * `executeAppAction`, which is what puts the move inside an Automerge
 * transaction and on the undo stack. `setDeviceParameter` itself clamps to the
 * declared range, calls `updateDeviceParam`, lands the value on
 * `Device.parameterValues` and records automation when the transport is in a
 * write mode — everything the old flush did, plus history.
 *
 * `handleSetDeviceParameter.describe()` runs *before* the write
 * (`executeAppAction.ts:90-92`) and snapshots the current stored value as its
 * `inverseAction`. Because the transient half no longer persists, that snapshot
 * is the value from before the gesture began rather than the second-to-last drag
 * sample — which is what makes one undo restore the whole sweep.
 *
 * Cost per gesture: one action, one Automerge transaction, one undo entry, and
 * strictly fewer project-truth writes during the drag than before.
 *
 * The pending preview is cancelled on commit: a rAF scheduled by the last
 * pointer-move would otherwise fire after the action and push a stale value back
 * into the engine, leaving audio and project truth disagreeing.
 */
export function setGlutenParamWithAudio<Key extends keyof GlutenPatch>(
    deviceId: string,
    key: Key,
    value: GlutenPatch[Key],
    isTransient = false
): void {
    const target = bridgeDeps.resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return;
    }

    setGlutenParam(deviceId, key, value);

    const encodedValue = encodeGlutenValue(key, value);
    if (encodedValue === null) {
        return;
    }

    // Amount sets Threshold and Ratio along with it, and VCA type sets Color,
    // so the panel moves them too. Back at the saved source they show, and
    // play, the saved ones.
    const linked = planStoredLinkedParameterWrites(deviceId, key, encodedValue);
    for (const { paramId, engine } of linked.writes) {
        if (
            paramId === GLUTEN_PARAM_IDS.threshold ||
            paramId === GLUTEN_PARAM_IDS.ratio ||
            paramId === GLUTEN_PARAM_IDS.vcaCharacter
        ) {
            setGlutenParam(deviceId, paramId, engine);
        }
    }

    const compositeKey = `${deviceId}:${key}`;
    const entry = { deviceId, key, value: encodedValue, linked: linked.writes };
    if (isTransient) {
        // An undo before the frame restores the saved value and the engine; this preview is then stale.
        const savedAtGesture = savedGlutenValue(deviceId, key);
        paramBatcher.schedule(compositeKey, entry, (scheduledKey, scheduled) => {
            if (Object.is(savedGlutenValue(deviceId, key), savedAtGesture)) {
                previewParam(scheduledKey, scheduled);
            }
        });
        return;
    }

    paramBatcher.cancel(compositeKey);
    // A gesture that ends where the project rests writes nothing, so the engine comes back from
    // the last preview here. Writing an unsaved default would derive over the values that play.
    // While an earlier commit is still saving, where the project rests is about to move.
    const restsAtProjectValue =
        linked.writes.length > 0 ? !linked.changesProject : savedGlutenValue(deviceId, key) === encodedValue;
    if (restsAtProjectValue && !commitsUnderWay.has(compositeKey)) {
        previewParam(compositeKey, entry);
        return;
    }
    trackCommit(
        compositeKey,
        bridgeDeps.executeUserAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId: target.deviceId, paramId: key, value: encodedValue },
        })
    );
}
