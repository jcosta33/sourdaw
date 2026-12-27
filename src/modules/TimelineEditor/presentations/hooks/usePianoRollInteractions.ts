/**
 * usePianoRollInteractions — Manages all pointer/keyboard gesture logic for
 * the PianoRoll editor: mouse-down/move/up, double-click, wheel zoom,
 * keyboard nudging, delete, step-input velocity, context menu, rubber-band
 * selection, lasso, and paint-mode draws.
 *
 * Extracted from PianoRoll.tsx to keep the view file focused on layout + rendering.
 */
import { useEffect, useEffectEvent, useState } from 'react';

import { type PianoRollMenu } from '../helpers/pianoRollConstants';

import {
    type PianoRollInteractionArgs,
    type PianoRollInteractionHandlers,
    createInteractionContext,
    resolveInteractionTargets,
} from './pianoRollInteractions/interactionModel';
import { handlePianoRollKeyDown } from './pianoRollInteractions/keyboardController';
import {
    handlePianoRollContextMenu,
    handlePianoRollDoubleClick,
    handlePianoRollMouseDown,
    handlePianoRollMouseLeave,
    handlePianoRollMouseMove,
} from './pianoRollInteractions/pointerGestures';
import { handlePianoRollMouseUp } from './pianoRollInteractions/pointerRelease';
import {
    attachPianoRollWheelZoom,
    attachPianoRollWindowBlurCancel,
    stopPianoRollAuditionsOnUnmount,
    usePianoRollInteractionRefs,
} from './pianoRollInteractions/usePianoRollInteractionLifecycle';

export function usePianoRollInteractions(args: PianoRollInteractionArgs): PianoRollInteractionHandlers {
    const { canvasRef, setZoom } = args;
    const refs = usePianoRollInteractionRefs(args);
    const cancelLassoOnWindowBlur = useEffectEvent(refs.cancelLasso);
    useEffect(() => attachPianoRollWindowBlurCancel(cancelLassoOnWindowBlur), []);
    const [ctxMenu, setCtxMenu] = useState<PianoRollMenu>(null);
    const [hoverCursor, setHoverCursor] = useState<string>('crosshair');
    const targets = resolveInteractionTargets(args);
    const context = createInteractionContext({
        args,
        refs,
        targets,
        ui: { ctxMenu, setCtxMenu, hoverCursor, setHoverCursor },
    });

    useEffect(() => attachPianoRollWheelZoom(canvasRef.current, setZoom), [canvasRef, setZoom]);
    // Unmount cleanup: stop any sounding audition / hover preview the hook started
    // so a closed editor never leaves an orphaned note ringing.
    const cleanupAuditionsOnUnmount = useEffectEvent(() => stopPianoRollAuditionsOnUnmount(refs));
    useEffect(() => cleanupAuditionsOnUnmount(), []);

    return {
        handleMouseDown: (event) => handlePianoRollMouseDown(context, event),
        handleMouseMove: (event) => handlePianoRollMouseMove(context, event),
        handleMouseUp: (event) => handlePianoRollMouseUp(context, event),
        handleMouseLeave: (event) => handlePianoRollMouseLeave(context, event),
        cancelLasso: refs.cancelLasso,
        handleDoubleClick: (event) => handlePianoRollDoubleClick(context, event),
        handleKeyDown: (event) => handlePianoRollKeyDown(context, event),
        handleContextMenu: (event) => handlePianoRollContextMenu(context, event),
        ctxMenu,
        setCtxMenu,
        hoverCursor,
    };
}
