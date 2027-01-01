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

function beginPointerPreview(
    refs: HoldRefs,
    svg: SVGSVGElement | null,
    event: ReactPointerEvent<SVGSVGElement>
): void {
    if (refs.pointerGestures.has(event.pointerId) || svg === null) {
        return;
    }
    try {
        event.currentTarget.setPointerCapture(event.pointerId);
    } catch (error) {
        void error;
    }
    const point = clientToSvgPoint(svg, event.clientX, event.clientY);
    if (point === null) {
        return;
    }
    const midi = hitTestVerticalKeyboard(point[0], point[1]);
    if (midi === null) {
        return;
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

type BuildPreviewHandlersOptions = {
    holdRefs: RefObject<HoldRefs>;
    svgRef: RefObject<SVGSVGElement | null>;
    focusedKey: number;
    setFocusedKey: (key: number) => void;
    setKeyboardFocused: (focused: boolean) => void;
};

function buildPreviewHandlers({
    holdRefs,
    svgRef,
    focusedKey,
    setFocusedKey,
    setKeyboardFocused,
}: BuildPreviewHandlersOptions): Pick<VerticalKeyboardPreviewResult, 'pointerHandlers' | 'keyboardHandlers'> {
    const onPointerEnd = (event: ReactPointerEvent<SVGSVGElement>): void => {
        releasePointerGesture(holdRefs.current, event.pointerId);
    };

    return {
        pointerHandlers: {
            onPointerDown: (event) => beginPointerPreview(holdRefs.current, svgRef.current, event),
            onPointerUp: onPointerEnd,
            onPointerCancel: onPointerEnd,
            onPointerLeave: onPointerEnd,
            onLostPointerCapture: onPointerEnd,
        },
        keyboardHandlers: {
            onFocus: () => setKeyboardFocused(true),
            onBlur: () => {
                setKeyboardFocused(false);
                releaseKeyboardHold(holdRefs.current);
            },
            onKeyDown: (event) => handleKeybedKeyDown(holdRefs.current, focusedKey, setFocusedKey, event),
            onKeyUp: (event) => {
                if (event.key === ' ' || event.key === 'Enter') {
                    releaseKeyboardHold(holdRefs.current);
                }
            },
        },
    };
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

    const holdRefs = useRef<HoldRefs>({
        pointerGestures: new Map(),
        keyboardHold: { active: false, release: undefined },
        onPreviewNote,
        onPreviewHoldChange,
    });

    useEffect(() => {
        holdRefs.current.onPreviewNote = onPreviewNote;
        holdRefs.current.onPreviewHoldChange = onPreviewHoldChange;
    }, [onPreviewNote, onPreviewHoldChange]);

    useEffect(() => {
        const refs = holdRefs.current;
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
    }, []);

    useEffect(() => {
        if (!active) {
            releaseAllHolds(holdRefs.current);
        }
    }, [active]);

    useEffect(() => {
        const refs = holdRefs.current;
        return () => {
            releaseAllHolds(refs);
        };
    }, [deviceId]);

    const handlers = buildPreviewHandlers({
        holdRefs,
        svgRef,
        focusedKey,
        setFocusedKey,
        setKeyboardFocused,
    });

    return {
        focusedKey,
        keyboardFocused,
        ...handlers,
    };
}
