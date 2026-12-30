import { externalPluginEditorTouchState, type ExternalPluginEditorTouch } from './externalPluginEditorTouchState';
import { watchExternalPluginParameterEvents } from './watchExternalPluginParameterEvents';

export function observeExternalPluginEditorTouches(observe: (event: ExternalPluginEditorTouch) => void): () => void {
    externalPluginEditorTouchState.observers.add(observe);
    watchExternalPluginParameterEvents();
    return () => {
        externalPluginEditorTouchState.observers.delete(observe);
    };
}
