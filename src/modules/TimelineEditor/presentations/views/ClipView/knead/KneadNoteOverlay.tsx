import { type ReactElement, useLayoutEffect, useRef } from 'react';

import { type NoteBlob } from '#/modules/Knead/stores';

import { RULER_HEIGHT } from '../../../../helpers/pianoRollConstants';
import { getBlobHandleVisibility } from '../../kneadWindowGeometry';

import {
    KNEAD_STRIP_HEIGHT,
    type KneadNoteBox,
    type KneadView,
    describeKneadTip,
    getKneadNoteBox,
} from './kneadEditorModel';

const TIP_HEIGHT = 18;
const TIP_GAP = 5;
const HANDLE_WIDTH = 3;

type KneadNoteTipProps = { box: KneadNoteBox; text: string; displayWidth: number };

/** Centred above the note, and moved in wherever that would leave the display. */
function KneadNoteTip({ box, text, displayWidth }: KneadNoteTipProps): ReactElement {
    const tipRef = useRef<HTMLDivElement>(null);

    useLayoutEffect(() => {
        const tip = tipRef.current;
        if (!tip) {
            return;
        }
        const centred = box.x + box.width / 2 - tip.offsetWidth / 2;
        const left = Math.max(0, Math.min(centred, displayWidth - tip.offsetWidth));
        tip.style.left = `${String(left)}px`;
    });

    return (
        <div
            ref={tipRef}
            data-knead-tip=""
            // The readout beside the canvas says this to a screen reader.
            aria-hidden="true"
            className="absolute whitespace-nowrap rounded-sm border border-[var(--color-piano-roll-line-bar)] bg-[var(--color-piano-roll-ruler)] px-1.5 text-caption leading-4 text-[var(--color-piano-roll-ink)]"
            style={{ top: Math.max(0, box.y - TIP_GAP - TIP_HEIGHT), height: TIP_HEIGHT }}
        >
            {text}
        </div>
    );
}

type KneadNoteOverlayProps = {
    blob: NoteBlob | undefined;
    view: KneadView;
    keyRoot: number;
    scaleName: string;
};

/** The end handles and the tip of the note that is pointed at or focused. */
export function KneadNoteOverlay({ blob, view, keyRoot, scaleName }: KneadNoteOverlayProps): ReactElement | null {
    if (!blob) {
        return null;
    }
    const box = getKneadNoteBox(blob, blob.pitchCenterCents, view);
    if (!box) {
        return null;
    }
    const middle = box.y + box.height / 2;
    const isInSight =
        middle >= RULER_HEIGHT &&
        middle < view.height - KNEAD_STRIP_HEIGHT &&
        box.x + box.width > 0 &&
        box.x < view.width;
    if (!isInSight) {
        return null;
    }
    const handles = getBlobHandleVisibility(blob, view.window);
    const text = describeKneadTip(blob.pitchCenterCents, keyRoot, scaleName);
    const handleStyle = { top: box.y, width: HANDLE_WIDTH, height: box.height };

    return (
        <>
            {handles.left ? (
                <div
                    data-knead-handle="left"
                    className="absolute bg-[var(--color-piano-roll-note-selected)] forced-color-adjust-none"
                    style={{ ...handleStyle, left: box.x }}
                />
            ) : null}
            {handles.right ? (
                <div
                    data-knead-handle="right"
                    className="absolute bg-[var(--color-piano-roll-note-selected)] forced-color-adjust-none"
                    style={{ ...handleStyle, left: box.x + box.width - HANDLE_WIDTH }}
                />
            ) : null}
            {text ? <KneadNoteTip box={box} text={text} displayWidth={view.width} /> : null}
        </>
    );
}
