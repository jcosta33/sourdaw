import {
    type KeyboardEvent as ReactKeyboardEvent,
    type PointerEvent as ReactPointerEvent,
    type RefObject,
    useEffect,
    useRef,
    useState,
} from 'react';

import {
    PIANO_KEY_COUNT,
    STRINGS_SVG_HEIGHT,
    STRINGS_SVG_WIDTH,
    hitTestVerticalKeyboard,
    pianoKeyToMidi,
} from '../helpers/grandBouleStringsModel';

type PreviewRelease = (() => void) | undefined;
type OnPreviewNote = (midiNote: number, velocity: number) => PreviewRelease;
type OnPreviewHoldChange = (held: boolean) => void;

type VerticalKeyboardPreviewOptions = {
    deviceId: string;
    svgRef: RefObject<SVGSVGElement | null>;
    onPreviewNote: OnPreviewNote;
    onPreviewHoldChange: OnPreviewHoldChange;
    active: boolean;
};

type VerticalKeyboardPreviewResult = {
    focusedKey: number;
    keyboardFocused: boolean;
    pointerHandlers: {
        onPointerDown: (event: ReactPointerEvent<SVGSVGElement>) => void;
        onPointerUp: (event: ReactPointerEvent<SVGSVGElement>) => void;
        onPointerCancel: (event: ReactPointerEvent<SVGSVGElement>) => void;
        onPointerLeave: (event: ReactPointerEvent<SVGSVGElement>) => void;
        onLostPointerCapture: (event: ReactPointerEvent<SVGSVGElement>) => void;
    };
    keyboardHandlers: {
        onFocus: () => void;
        onBlur: () => void;
        onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
        onKeyUp: (event: ReactKeyboardEvent<HTMLElement>) => void;
    };
};

type HoldRefs = {
    pointerGestures: Map<number, PreviewRelease>;
    keyboardHold: { active: boolean; release: PreviewRelease };
    onPreviewNote: OnPreviewNote;
    onPreviewHoldChange: OnPreviewHoldChange;
};

function syncHoldChange(refs: HoldRefs): void {
    const anyHeld = refs.pointerGestures.size > 0 || refs.keyboardHold.active;
    refs.onPreviewHoldChange(anyHeld);
}

function releasePointerGesture(refs: HoldRefs, pointerId: number): void {
    if (!refs.pointerGestures.has(pointerId)) {
        return;
    }
    const release = refs.pointerGestures.get(pointerId);
    refs.pointerGestures.delete(pointerId);
    syncHoldChange(refs);
    release?.();
}

function releaseKeyboardHold(refs: HoldRefs): void {
    if (!refs.keyboardHold.active) {
        return;
    }
    const release = refs.keyboardHold.release;
    refs.keyboardHold = { active: false, release: undefined };
    syncHoldChange(refs);
    release?.();
}

function releaseAllHolds(refs: HoldRefs): void {
    for (const pointerId of Array.from(refs.pointerGestures.keys())) {
        releasePointerGesture(refs, pointerId);
    }
    releaseKeyboardHold(refs);
}

function clientToSvgPoint(svg: SVGSVGElement, clientX: number, clientY: number): [number, number] | null {
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
        return null;
    }
    const svgX = ((clientX - rect.left) / rect.width) * STRINGS_SVG_WIDTH;
    const svgY = ((clientY - rect.top) / rect.height) * STRINGS_SVG_HEIGHT;
    return [svgX, svgY];
}

function nextFocusedKey(currentKey: number, key: string): number | null {
    if (key === 'ArrowUp') {
        return Math.max(1, currentKey - 1);
    }
    if (key === 'ArrowDown') {
        return Math.min(PIANO_KEY_COUNT, currentKey + 1);
    }
    if (key === 'Home') {
        return 1;
    }
    if (key === 'End') {
        return PIANO_KEY_COUNT;
    }
    return null;
}

function beginPointerPreview(refs: HoldRefs, svg: SVGSVGElement | null, event: ReactPointerEvent<SVGSVGElement>): void {
    if (refs.pointerGestures.has(event.pointerId) || svg === null) {
        return;
    }
    const point = clientToSvgPoint(svg, event.clientX, event.clientY);
    if (point === null) {
        return;
    }
    const midi = hitTestVerticalKeyboard(point[0], point[1]);
    if (midi === null) {
        return;
    }
    try {
        event.currentTarget.setPointerCapture(event.pointerId);
    } catch (error) {
        void error;
    }
    const release = refs.onPreviewNote(midi, 0.8);
    refs.pointerGestures.set(event.pointerId, release);
    syncHoldChange(refs);
}

function handleKeybedKeyDown(
    refs: HoldRefs,
    focusedKey: number,
    setFocusedKey: (key: number) => void,
    event: ReactKeyboardEvent<HTMLElement>
): void {
    const targetKey = nextFocusedKey(focusedKey, event.key);
    if (targetKey !== null) {
        event.preventDefault();
        if (targetKey !== focusedKey) {
            releaseKeyboardHold(refs);
            setFocusedKey(targetKey);
        }
        return;
    }
    if (event.key !== ' ' && event.key !== 'Enter') {
        return;
    }
    event.preventDefault();
    if (event.repeat || refs.keyboardHold.active) {
        return;
    }
    const release = refs.onPreviewNote(pianoKeyToMidi(focusedKey), 0.8);
    refs.keyboardHold = { active: true, release };
    syncHoldChange(refs);
}

function usePreviewHoldLifecycle(holdRef: RefObject<HoldRefs>, active: boolean, deviceId: string): void {
    useEffect(() => {
        const refs = holdRef.current;
        const onWindowPointerEnd = (event: PointerEvent): void => {
            releasePointerGesture(refs, event.pointerId);
        };
        const onWindowBlur = (): void => {
            releaseAllHolds(refs);
        };
        window.addEventListener('pointerup', onWindowPointerEnd);
        window.addEventListener('pointercancel', onWindowPointerEnd);
        window.addEventListener('blur', onWindowBlur);
        return () => {
            window.removeEventListener('pointerup', onWindowPointerEnd);
            window.removeEventListener('pointercancel', onWindowPointerEnd);
            window.removeEventListener('blur', onWindowBlur);
            releaseAllHolds(refs);
        };
    }, [holdRef]);

    useEffect(() => {
        if (!active) {
            releaseAllHolds(holdRef.current);
        }
    }, [active, holdRef]);

    useEffect(() => {
        const refs = holdRef.current;
        return () => {
            releaseAllHolds(refs);
        };
    }, [deviceId, holdRef]);
}

export function useVerticalKeyboardPreview({
    deviceId,
    svgRef,
    onPreviewNote,
    onPreviewHoldChange,
    active,
}: VerticalKeyboardPreviewOptions): VerticalKeyboardPreviewResult {
    const [focusedKey, setFocusedKey] = useState(40);
    const [keyboardFocused, setKeyboardFocused] = useState(false);

    const holdRef = useRef<HoldRefs>({
        pointerGestures: new Map(),
        keyboardHold: { active: false, release: undefined },
        onPreviewNote,
        onPreviewHoldChange,
    });

    useEffect(() => {
        holdRef.current.onPreviewNote = onPreviewNote;
        holdRef.current.onPreviewHoldChange = onPreviewHoldChange;
    }, [onPreviewNote, onPreviewHoldChange]);

    usePreviewHoldLifecycle(holdRef, active, deviceId);

    const onPointerEnd = (event: ReactPointerEvent<SVGSVGElement>): void => {
        releasePointerGesture(holdRef.current, event.pointerId);
    };

    return {
        focusedKey,
        keyboardFocused,
        pointerHandlers: {
            onPointerDown: (event) => beginPointerPreview(holdRef.current, svgRef.current, event),
            onPointerUp: onPointerEnd,
            onPointerCancel: onPointerEnd,
            onPointerLeave: onPointerEnd,
            onLostPointerCapture: onPointerEnd,
        },
        keyboardHandlers: {
            onFocus: () => setKeyboardFocused(true),
            onBlur: () => {
                setKeyboardFocused(false);
                releaseKeyboardHold(holdRef.current);
            },
            onKeyDown: (event) => handleKeybedKeyDown(holdRef.current, focusedKey, setFocusedKey, event),
            onKeyUp: (event) => {
                if (event.key === ' ' || event.key === 'Enter') {
                    releaseKeyboardHold(holdRef.current);
                }
            },
        },
    };
}
