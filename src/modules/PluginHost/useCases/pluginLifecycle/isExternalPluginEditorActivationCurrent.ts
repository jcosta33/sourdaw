import { externalPluginEditorTouchState } from './externalPluginEditorTouchState';

export function isExternalPluginEditorActivationCurrent(instanceId: string, generation: number): boolean {
    return externalPluginEditorTouchState.activations.get(instanceId)?.generation === generation;
}
