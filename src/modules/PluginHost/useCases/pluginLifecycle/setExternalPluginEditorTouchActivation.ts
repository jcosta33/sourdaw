import { externalPluginEditorTouchState } from './externalPluginEditorTouchState';

export function setExternalPluginEditorTouchActivation(instanceId: string, generation: number | undefined): void {
    const { activations, observers } = externalPluginEditorTouchState;
    const previous = activations.get(instanceId);
    if (previous?.generation === generation) {
        return;
    }
    activations.delete(instanceId);
    if (previous) {
        for (const [parameterId, gesture] of previous.gestures) {
            for (const observe of observers) {
                observe({ instanceId, parameterId, generation: previous.generation, gesture, kind: 'cancel' });
            }
        }
    }
    if (generation !== undefined && Number.isSafeInteger(generation) && generation > 0) {
        activations.set(instanceId, { generation, gestures: new Map() });
    }
}
