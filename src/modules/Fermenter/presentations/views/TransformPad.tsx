/**
 * The Scene Morph tab: a pad between four sounds. The pad's place is not stored in the patch, so until it is
 * first moved it says nothing about what is heard: the dot is a ring and no shares are shown.
 */
import { type ReactElement, useId, useRef, useState } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type FermenterPatch, DEFAULT_PATCH } from '../../models/FermenterPatch';
import { beginFermenterMorphGesture } from '../../useCases/beginFermenterMorphGesture';
import { FERMENTER_PRESETS } from '../../useCases/fermenterQueries/helpers';
import { bilinearPatch } from '../../useCases/presetMorph/bilinearPatch';
import { formatPercent } from '../components/knobValueText';
import { PAD_SCREEN_CLASS_NAME, PadArtwork } from '../components/PadArtwork';
import { usePadDrag } from '../hooks/usePadDrag';

type TransformPadProps = { deviceId: string; hidden?: boolean };

/** Top left, top right, bottom left, bottom right. */
const CORNER_PRESETS = ['fermenter-init', 'fermenter-supersaw', 'fermenter-dark-drone', 'fermenter-acid-bass'];
const CORNER_CLASS_NAMES = [
    'top-[7px] left-2.5 items-start',
    'top-[7px] right-2.5 items-end',
    'bottom-[7px] left-2.5 items-start',
    'right-2.5 bottom-[7px] items-end',
];

/** A place on the pad, each axis 0 to 1, `y` counted upwards. */
type Position = { x: number; y: number };

const MIDDLE: Position = { x: 0.5, y: 0.5 };

type Drag = {
    morph: ReturnType<typeof beginFermenterMorphGesture>;
    /** Where the pad stood at the press. */
    held: Position | null;
    moved: boolean;
};

function presetToPatch(presetId: string): FermenterPatch {
    const preset = FERMENTER_PRESETS.find((entry) => entry.id === presetId);
    if (!preset) {
        return { ...DEFAULT_PATCH };
    }

    const values = preset.devices[0]?.parameterValues;
    if (!values) {
        return { ...DEFAULT_PATCH };
    }

    const patch: FermenterPatch = { ...DEFAULT_PATCH, name: preset.name, macros: [...DEFAULT_PATCH.macros] };
    for (const [key, value] of Object.entries(values)) {
        if (key in patch && typeof value === 'number') {
            (patch as Record<string, unknown>)[key] = value;
        } else if (key.startsWith('macro') && typeof value === 'number') {
            const idx = parseInt(key.slice(5), 10);
            if (idx >= 0 && idx < 8) {
                patch.macros[idx] = value;
            }
        }
    }

    return patch;
}

/** Each corner's share of the sound, in the corners' order. */
function cornerWeights({ x, y }: Position): [number, number, number, number] {
    const down = 1 - y;
    return [(1 - x) * (1 - down), x * (1 - down), (1 - x) * down, x * down];
}

type CornerProps = {
    className: string;
    name: string;
    /** Null until the pad has been moved. */
    share: string | null;
    strongest: boolean;
};

const Corner = ({ className, name, share, strongest }: CornerProps): ReactElement => (
    <span
        data-scene-corner={name}
        className={cn(
            'absolute flex flex-col text-[11px] leading-[14px] tabular-nums',
            strongest ? 'text-text-primary' : 'text-screen-label',
            className
        )}
    >
        <span>{name}</span>
        {share === null ? null : <span>{share}</span>}
    </span>
);

export const TransformPad = ({ deviceId, hidden = false }: TransformPadProps): ReactElement => {
    const descriptionId = useId();
    const [position, setPosition] = useState<Position | null>(null);
    const dragRef = useRef<Drag | null>(null);
    const [corners] = useState(() => CORNER_PRESETS.map(presetToPatch));

    const at = position ?? MIDDLE;
    const names = corners.map((patch) => patch.name.replace('Fermenter — ', ''));
    const weights = cornerWeights(at);
    const shares = position === null ? null : weights.map(formatPercent);
    const strongest = Math.max(...weights);
    const sentence = shares === null ? '' : names.map((name, index) => `${name} ${shares[index]}`).join(', ');

    function start(): boolean {
        dragRef.current = { morph: beginFermenterMorphGesture(deviceId), held: position, moved: false };
        return true;
    }

    function move(x: number, y: number): boolean {
        const drag = dragRef.current;
        if (!drag) {
            return false;
        }
        // A press that takes hold of the dot leaves the sound as it is until the pointer moves.
        if (!drag.moved && x === at.x && y === at.y) {
            return true;
        }
        const [topLeft, topRight, bottomLeft, bottomRight] = corners;
        const morphed = bilinearPatch(topLeft!, topRight!, bottomLeft!, bottomRight!, x, 1 - y);
        morphed.name = 'Transform';
        if (!drag.morph.apply(morphed)) {
            return false;
        }
        drag.moved = true;
        setPosition({ x, y });
        return true;
    }

    function cancel(): void {
        const drag = dragRef.current;
        dragRef.current = null;
        if (drag) {
            setPosition(drag.held);
            drag.morph.revert();
        }
    }

    const pointer = usePadDrag({
        xValue: at.x,
        yValue: at.y,
        spoken: sentence,
        onGestureStart: start,
        onPointerChange: move,
        onGestureEnd: () => {
            dragRef.current = null;
        },
        onGestureCancel: cancel,
    });

    return (
        <div hidden={hidden} className="flex min-w-0 flex-1 flex-col">
            <div
                role="group"
                aria-label="Scene morph"
                aria-describedby={descriptionId}
                className={cn(PAD_SCREEN_CLASS_NAME, 'min-h-[200px] flex-1', FORCED_EDGE_CLASS_NAME)}
                style={{ cursor: 'crosshair', touchAction: 'none' }}
                {...pointer.handlers}
            >
                <PadArtwork x={at.x} y={at.y} hollow={position === null}>
                    {names.map((name, index) => (
                        <Corner
                            key={name}
                            className={CORNER_CLASS_NAMES[index] ?? ''}
                            name={name}
                            share={shares?.[index] ?? null}
                            strongest={shares !== null && weights[index] === strongest}
                        />
                    ))}
                </PadArtwork>
                <span id={descriptionId} hidden>
                    {`Pointer control. From the top left, the corners are ${names.join(', ')}.`}
                </span>
                <span className="sr-only" aria-live="polite" aria-atomic="true">
                    {pointer.heldSpoken ?? sentence}
                </span>
            </div>
        </div>
    );
};
