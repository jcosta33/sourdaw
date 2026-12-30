/**
 * The Scene Morph tab: a pad between four sounds. The pad's place is not stored in the patch, so until it is
 * first moved, and once the sound is changed some other way, it says nothing about what is heard: the dot is a
 * ring and no shares are shown.
 */
import { type ReactElement, useId, useState } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type FermenterPatch, DEFAULT_PATCH } from '../../models/FermenterPatch';
import { FERMENTER_PRESETS } from '../../useCases/fermenterQueries/helpers';
import { formatPercent } from '../components/knobValueText';
import { PAD_SCREEN_CLASS_NAME, PadArtwork } from '../components/PadArtwork';
import { PadAxisSlider } from '../components/PadAxisSlider';
import { usePadDrag } from '../hooks/usePadDrag';
import { type MorphCorners, type MorphPosition, useSceneMorph } from '../hooks/useSceneMorph';

type TransformPadProps = { deviceId: string; hidden?: boolean };

/**
 * The sliders draw nothing, so the pad shows the keyboard's focus on either of them. It is an outline because a
 * ring is a shadow, which would take the place of the screen's recess. Forced colours already outline the pad,
 * so there the focused outline is thicker.
 */
const FOCUSED_SLIDER_CLASS_NAME =
    'has-[:focus-visible]:outline-solid has-[:focus-visible]:outline-1 has-[:focus-visible]:-outline-offset-1 has-[:focus-visible]:outline-ring forced-colors:has-[:focus-visible]:outline-2 forced-colors:has-[:focus-visible]:-outline-offset-2 forced-colors:has-[:focus-visible]:outline-[CanvasText]';

type MorphSlidersProps = {
    at: MorphPosition;
    applied: boolean;
    onSet: (to: MorphPosition) => void;
};

const MorphSliders = ({ at, applied, onSet }: MorphSlidersProps): ReactElement => (
    <>
        <PadAxisSlider
            name="Scene morph X"
            orientation="horizontal"
            words="Left to right"
            value={at.x}
            applied={applied}
            onSet={(x) => onSet({ x, y: at.y })}
        />
        <PadAxisSlider
            name="Scene morph Y"
            orientation="vertical"
            words="Bottom to top"
            value={at.y}
            applied={applied}
            onSet={(y) => onSet({ x: at.x, y })}
        />
    </>
);

const CORNER_CLASS_NAMES = [
    'top-[7px] left-2.5 items-start',
    'top-[7px] right-2.5 items-end',
    'bottom-[7px] left-2.5 items-start',
    'right-2.5 bottom-[7px] items-end',
];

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

/** The four sounds, at the top left, top right, bottom left and bottom right. */
function cornerPatches(): MorphCorners {
    return [
        presetToPatch('fermenter-init'),
        presetToPatch('fermenter-supersaw'),
        presetToPatch('fermenter-dark-drone'),
        presetToPatch('fermenter-acid-bass'),
    ];
}

/** Each corner's share of the sound, in the corners' order. */
function cornerWeights({ x, y }: MorphPosition): [number, number, number, number] {
    const down = 1 - y;
    return [(1 - x) * (1 - down), x * (1 - down), (1 - x) * down, x * down];
}

type CornerProps = {
    className: string;
    name: string;
    /** Null while the pad's place is not in the sound. */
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

/**
 * Says for sight what the hollow dot marks; the pad's description says it to a screen reader. It stands a line
 * higher on a pad too narrow to hold it between the bottom corners' names.
 */
const NotApplied = (): ReactElement => (
    <span
        aria-hidden="true"
        // The display's own ground round the text hides the middle line behind it; the negative margin leaves
        // the text where it stands without it.
        className="pointer-events-none absolute bottom-[21px] left-1/2 -my-0.5 -translate-x-1/2 bg-screen p-0.5 text-[11px] leading-[14px] whitespace-nowrap text-screen-label forced-colors:bg-[Canvas] @[240px]:bottom-[7px]"
    >
        Not applied
    </span>
);

/** Each corner's name with its share of the sound at a place, in the corners' order. */
function namedShares(names: readonly string[], at: MorphPosition): string {
    const weights = cornerWeights(at);
    return names.map((name, index) => `${name} ${formatPercent(weights[index] ?? 0)}`).join(', ');
}

/** The corners as they stand in the sound, for a screen reader that reads through the pad. */
function describedCorners(names: readonly string[], at: MorphPosition, applied: boolean): string {
    if (applied) {
        return `From the top left, the corners are ${namedShares(names, at)}.`;
    }
    return `From the top left, the corners are ${names.join(', ')}. The pad’s place is not applied to the sound.`;
}

/** The shares said once a drag is released; nothing before one, or after a key, which its slider says. */
function releasedSentence(names: readonly string[], released: MorphPosition | null): string {
    return released === null ? '' : namedShares(names, released);
}

export const TransformPad = ({ deviceId, hidden = false }: TransformPadProps): ReactElement => {
    const descriptionId = useId();
    const [corners] = useState(cornerPatches);
    const morph = useSceneMorph(deviceId, corners);
    const { applied, at } = morph;

    const names = corners.map((patch) => patch.name.replace('Fermenter — ', ''));
    const weights = cornerWeights(at);
    const shares = applied ? weights.map(formatPercent) : null;
    const strongest = Math.max(...weights);
    const sentence = releasedSentence(names, morph.released);

    const pointer = usePadDrag({
        xValue: at.x,
        yValue: at.y,
        onGestureStart: morph.start,
        onPointerChange: morph.move,
        onGestureEnd: morph.end,
        onGestureCancel: morph.cancel,
    });

    function setByKey(to: MorphPosition): void {
        // A held pointer has the pad until it lets go.
        if (!pointer.isDragging()) {
            morph.set(to);
        }
    }

    return (
        <div hidden={hidden} className="flex min-w-0 flex-1 flex-col">
            <div
                role="group"
                aria-label="Scene morph"
                aria-describedby={descriptionId}
                className={cn(
                    PAD_SCREEN_CLASS_NAME,
                    '@container min-h-[200px] flex-1',
                    FORCED_EDGE_CLASS_NAME,
                    FOCUSED_SLIDER_CLASS_NAME
                )}
                style={{ cursor: 'crosshair', touchAction: 'none' }}
                {...pointer.handlers}
            >
                <PadArtwork x={at.x} y={at.y} hollow={!applied}>
                    {names.map((name, index) => (
                        <Corner
                            key={name}
                            className={CORNER_CLASS_NAMES[index] ?? ''}
                            name={name}
                            share={shares?.[index] ?? null}
                            strongest={shares !== null && weights[index] === strongest}
                        />
                    ))}
                    {applied ? null : <NotApplied />}
                </PadArtwork>
                <MorphSliders at={at} applied={applied} onSet={setByKey} />
                <span id={descriptionId} className="sr-only">
                    {describedCorners(names, at, applied)}
                </span>
                <span className="sr-only" aria-live="polite" aria-atomic="true">
                    {sentence}
                </span>
            </div>
        </div>
    );
};
