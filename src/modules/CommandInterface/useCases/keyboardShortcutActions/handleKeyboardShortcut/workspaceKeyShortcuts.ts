import { getLastClipEndBeat } from '#/modules/Arrangement/useCases';
import { seekPlayhead } from '#/modules/Transport/useCases';
import { getToolForKeyPress, setEditingTool, startToolSwap } from '#/modules/WorkspaceShell/useCases';

import { goToNextMarker } from '../../selectionHelpers/goToNextMarker';
import { goToPreviousMarker } from '../../selectionHelpers/goToPreviousMarker';

import type { CommandEventBus } from '#/modules/Command/useCases';
import type { KeyDescriptor } from './keyDescriptor';

function handleSimpleKeys(desc: KeyDescriptor, eventBus: CommandEventBus): boolean {
    const { key } = desc;
    // NOTE: no shortcut-store definitions loop here. The outer
    // `handleKeydown` already iterates every definition with `matches()`
    // and returns on the first match (with identical input-gating and
    // loop-station-pad gating) before delegating to `handleSimpleKeys`, so
    // a second copy of that loop could never find a match the outer loop
    // hadn't already consumed. This function only handles the keys that
    // have no shortcut-store definition (`Home`, `End`, `[`, `]`, the
    // numeric / letter tool selectors, and the `L` scroll-to-playhead).
    switch (key) {
        case 'L':
            void eventBus.emit('zoom.scrollToPlayhead', undefined);
            return false;
        case 'Home':
            void seekPlayhead(0);
            return true;
        case 'End':
            void seekPlayhead(getLastClipEndBeat());
            return true;
        case ']':
            goToNextMarker();
            return false;
        case '[':
            goToPreviousMarker();
            return false;
        default: {
            // Tool keys are unshifted. Shift+1 now reaches here as `1`
            // rather than `!`, and must not select the tool `1` selects.
            const tool = desc.shift ? null : getToolForKeyPress(desc);
            if (tool) {
                setEditingTool(tool);
            }
            return false;
        }
    }
}

export function handleWorkspaceKeyShortcut(desc: KeyDescriptor, eventBus: CommandEventBus): boolean {
    const { key } = desc;

    // R-A3: Track hold duration for tool shortcuts (press-and-hold for temporary swap)
    const tool = getToolForKeyPress({ ...desc, key: key.toLowerCase() });
    if (tool && !desc.shift && !desc.repeat) {
        startToolSwap({
            key,
            timestamp: performance.now(),
            tool,
        });
    }

    return handleSimpleKeys(desc, eventBus);
}
