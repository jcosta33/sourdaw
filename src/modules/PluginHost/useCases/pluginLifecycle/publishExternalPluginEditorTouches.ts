import { type PluginParameterEvents } from '../../repositories/pluginBridge/types';

import { externalPluginEditorTouchState, type ExternalPluginEditorTouch } from './externalPluginEditorTouchState';

type Activation = NonNullable<ReturnType<typeof externalPluginEditorTouchState.activations.get>>;
type ParameterEvent = PluginParameterEvents['events'][number];

function readTouch(
    instanceId: string,
    activation: Activation,
    event: ParameterEvent
): ExternalPluginEditorTouch | undefined {
    if (event.kind === 'gesture_begin' && event.editor === true) {
        if (!activation.gestures.has(event.param_id)) {
            activation.gestures.set(event.param_id, externalPluginEditorTouchState.nextGesture++);
        }
        return undefined;
    }
    const gesture = activation.gestures.get(event.param_id);
    if (gesture === undefined || (event.editor !== true && event.cancelled !== true)) {
        return undefined;
    }
    const address = { instanceId, parameterId: event.param_id, generation: activation.generation, gesture };
    if (event.kind === 'value' && event.value !== undefined) {
        return { ...address, kind: 'value', value: event.value };
    }
    if (event.kind !== 'gesture_end') {
        return undefined;
    }
    activation.gestures.delete(event.param_id);
    return { ...address, kind: event.cancelled === true ? 'cancel' : 'release' };
}

export function publishExternalPluginEditorTouches(batch: PluginParameterEvents): void {
    const state = externalPluginEditorTouchState;
    const activation = state.activations.get(batch.instance_id);
    if (!activation || activation.generation !== batch.generation) {
        return;
    }
    for (const event of batch.events) {
        const touch = readTouch(batch.instance_id, activation, event);
        if (!touch) {
            continue;
        }
        for (const observe of state.observers) {
            observe(touch);
        }
    }
}
