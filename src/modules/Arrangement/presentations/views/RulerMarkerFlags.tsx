import { Fragment, type ReactElement, type RefObject, useLayoutEffect, useRef, useState } from 'react';

import { type timeSignatureMapStore, type transportStore } from '#/modules/Transport/stores';
import { createMusicalPositionProjector } from '#/modules/Transport/useCases';
import { isMacPlatform } from '#/utils/platformCapabilities';

import { type Marker } from '../../models/Marker';
import { setScrollX } from '../../stores/timelineViewStore';

import {
    addMarkerAt,
    describeMarkerPosition,
    moveMarkerFlag,
    readMarkerBeat,
    removeMarkerFlag,
    renameMarkerFlag,
    setMarkerFlagColor,
} from './markerFlagActions';
import { getMarkerFlagKeyIntent } from './markerFlagKeyboard';
import { RULER_CLOTH_WIDTH, RULER_POLE_WIDTH, sortMarkersByBeat } from './rulerFlagLayout';
import { RulerMarkerFlag } from './RulerMarkerFlag';
import { RulerMarkerMenu } from './RulerMarkerMenu';
import { RulerMarkerNameField } from './RulerMarkerNameField';
import { type RulerMarkerFlagsModel } from './useRulerMarkerFlags';

/** Room left beside a flag scrolled into view. */
const REVEAL_MARGIN_PX = 24;
const FLAG_REACH_PX = RULER_POLE_WIDTH + RULER_CLOTH_WIDTH;

type RulerMarkerFlagsProps = {
    model: RulerMarkerFlagsModel;
    surfaceRef: RefObject<HTMLDivElement | null>;
    pixelsPerBeat: number;
    scrollX: number;
    transport: typeof transportStore.value;
    meterMap: typeof timeSignatureMapStore.value;
};

/** The ruler takes focus only when the last flag is deleted, so a mouse press never focuses it. */
function focusRuler(surface: HTMLElement | null): void {
    if (!surface) {
        return;
    }
    surface.tabIndex = -1;
    surface.addEventListener('blur', () => surface.removeAttribute('tabindex'), { once: true });
    surface.focus();
}

export const RulerMarkerFlags = ({
    model,
    surfaceRef,
    pixelsPerBeat,
    scrollX,
    transport,
    meterMap,
}: RulerMarkerFlagsProps): ReactElement => {
    const { markers, flags, tabStopId, viewWidth, drag, longPress, editingId, menu } = model;
    const [announcement, setAnnouncement] = useState('');
    const [focusRequest, setFocusRequest] = useState<{ markerId: string } | null>(null);
    const handledFocusRef = useRef<{ markerId: string } | null>(null);
    const buttonsRef = useRef(new Map<string, HTMLButtonElement>());
    /** The beat each marker is headed for, and how many keyboard moves have yet to settle. */
    const pendingMovesRef = useRef(new Map<string, { beat: number; count: number }>());

    // A requested flag may only be laid out by the render the request causes.
    useLayoutEffect(() => {
        if (!focusRequest || handledFocusRef.current === focusRequest) {
            return;
        }
        const button = buttonsRef.current.get(focusRequest.markerId);
        if (button) {
            handledFocusRef.current = focusRequest;
            button.focus({ preventScroll: true });
        }
    });

    const project = createMusicalPositionProjector({
        transport,
        tempoMap: null,
        timeSignatureMap: meterMap,
    });

    const reveal = (beat: number): void => {
        const contentX = beat * pixelsPerBeat;
        const poleX = contentX - scrollX;
        if (poleX < 0) {
            setScrollX(contentX - REVEAL_MARGIN_PX);
        } else if (poleX + FLAG_REACH_PX > viewWidth) {
            setScrollX(contentX + FLAG_REACH_PX + REVEAL_MARGIN_PX - viewWidth);
        }
    };

    const focusFlag = (marker: Marker): void => {
        reveal(marker.beat);
        model.setActiveId(marker.id);
        setFocusRequest({ markerId: marker.id });
    };

    const openFlagMenu = (markerId: string, x: number, y: number, fromKeyboard: boolean): void => {
        model.setActiveId(markerId);
        model.setMenu({ kind: 'marker', x, y, markerId, fromKeyboard });
    };

    const moveByBeat = async (marker: Marker, step: -1 | 1): Promise<void> => {
        // Counted from where the moves still pending will leave it, else from where it stands now.
        const pending = pendingMovesRef.current.get(marker.id);
        const from = pending?.beat ?? readMarkerBeat(marker.id);
        if (from === null) {
            return;
        }
        const beat = Math.max(0, from + step);
        if (beat === from) {
            return;
        }
        pendingMovesRef.current.set(marker.id, { beat, count: (pending?.count ?? 0) + 1 });

        const moved = await moveMarkerFlag(marker.id, beat);

        const stillPending = pendingMovesRef.current.get(marker.id);
        if (stillPending) {
            stillPending.count -= 1;
            if (stillPending.count === 0) {
                pendingMovesRef.current.delete(marker.id);
            }
        }
        if (!moved) {
            return;
        }
        focusFlag({ ...marker, beat });
        const position = describeMarkerPosition(beat, createMusicalPositionProjector());
        setAnnouncement(`${marker.name} moved to ${position}`);
    };

    const deleteMarker = async (markerId: string, moveFocus: boolean): Promise<void> => {
        const ordered = sortMarkersByBeat(markers);
        const index = ordered.findIndex((marker) => marker.id === markerId);
        const marker = ordered[index];
        if (!marker || !(await removeMarkerFlag(markerId))) {
            return;
        }
        setAnnouncement(`${marker.name} deleted`);
        if (!moveFocus) {
            return;
        }
        const neighbour = ordered[index + 1] ?? ordered[index - 1];
        if (neighbour) {
            focusFlag(neighbour);
            return;
        }
        focusRuler(surfaceRef.current);
    };

    const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, marker: Marker): void => {
        const intent = getMarkerFlagKeyIntent(event);
        if (!intent) {
            return;
        }
        // Claims the key, so Enter does not also stop the transport nor Delete remove the selected clips.
        event.preventDefault();

        if (intent.type === 'focus') {
            const ordered = sortMarkersByBeat(markers);
            const index = ordered.findIndex((candidate) => candidate.id === marker.id);
            const targets = {
                previous: ordered[index - 1],
                next: ordered[index + 1],
                first: ordered[0],
                last: ordered.at(-1),
            };
            const target = targets[intent.to];
            if (target) {
                focusFlag(target);
            }
            return;
        }
        if (intent.type === 'move') {
            void moveByBeat(marker, intent.step);
            return;
        }
        if (intent.type === 'rename') {
            model.setEditingId(marker.id);
            return;
        }
        if (intent.type === 'delete') {
            // A held key must not work through the whole row of markers.
            if (!event.repeat) {
                void deleteMarker(marker.id, true);
            }
            return;
        }
        const rect = event.currentTarget.getBoundingClientRect();
        openFlagMenu(marker.id, rect.left, rect.bottom, true);
    };

    const finishRename = (marker: Marker, name: string | null, returnFocus: boolean): void => {
        if (name !== null) {
            renameMarkerFlag(marker.id, name);
        }
        model.setEditingId(null);
        if (returnFocus) {
            focusFlag(marker);
        }
    };

    return (
        <>
            {markers.length > 0 ? (
                // Clip, not hidden: focusing a flag out of view must not scroll the ruler under its canvas.
                <div
                    role="group"
                    aria-label="Timeline markers"
                    className="pointer-events-none absolute inset-0 overflow-clip"
                >
                    {flags.map((flag) => {
                        const marker = markers.find((candidate) => candidate.id === flag.id);
                        if (!marker) {
                            return null;
                        }
                        const isNaming = editingId === flag.id;

                        return (
                            <Fragment key={flag.id}>
                                <RulerMarkerFlag
                                    flag={flag}
                                    ref={(button) => {
                                        if (!button) {
                                            return undefined;
                                        }
                                        buttonsRef.current.set(flag.id, button);
                                        return () => {
                                            buttonsRef.current.delete(flag.id);
                                        };
                                    }}
                                    tabIndex={flag.id === tabStopId ? 0 : -1}
                                    aria-label={`${marker.name}, ${describeMarkerPosition(flag.beat, project)}`}
                                    onFocus={() => {
                                        model.setActiveId(flag.id);
                                        const isOutOfView = flag.poleX + FLAG_REACH_PX < 0 || flag.poleX > viewWidth;
                                        if (isOutOfView) {
                                            reveal(marker.beat);
                                        }
                                    }}
                                    onPointerDown={(event) => {
                                        event.stopPropagation();
                                        longPress.start(event, ({ clientX, clientY }) => {
                                            drag.cancel();
                                            openFlagMenu(marker.id, clientX, clientY, false);
                                        });
                                    }}
                                    onMouseDown={(event) => {
                                        // A press on a flag is never a seek, a scrub or a loop.
                                        event.stopPropagation();
                                        const isSecondary = event.button !== 0 || (event.ctrlKey && isMacPlatform());
                                        // While naming, the press is left alone so that it blurs the field, which commits.
                                        if (isSecondary || isNaming || longPress.hasFired()) {
                                            return;
                                        }
                                        event.preventDefault();
                                        event.currentTarget.focus({ preventScroll: true });
                                        drag.start(event.clientX, marker);
                                    }}
                                    onDoubleClick={(event) => {
                                        event.stopPropagation();
                                        if (!longPress.hasFired()) {
                                            model.setEditingId(marker.id);
                                        }
                                    }}
                                    onContextMenu={(event) => {
                                        event.preventDefault();
                                        event.stopPropagation();
                                        if (drag.isDragging()) {
                                            return;
                                        }
                                        longPress.settle();
                                        openFlagMenu(marker.id, event.clientX, event.clientY, false);
                                    }}
                                    onKeyDown={(event) => handleKeyDown(event, marker)}
                                />
                                {isNaming ? (
                                    <RulerMarkerNameField
                                        name={marker.name}
                                        left={Math.max(0, flag.poleX + FLAG_REACH_PX)}
                                        onDone={(name, returnFocus) => finishRename(marker, name, returnFocus)}
                                    />
                                ) : null}
                            </Fragment>
                        );
                    })}
                </div>
            ) : null}
            <p role="status" aria-live="polite" aria-atomic="true" className="sr-only">
                {announcement}
            </p>
            {menu ? (
                <RulerMarkerMenu
                    menu={menu}
                    onClose={() => model.setMenu(null)}
                    onAdd={addMarkerAt}
                    onRename={model.setEditingId}
                    onColor={setMarkerFlagColor}
                    onDelete={(markerId, fromKeyboard) => void deleteMarker(markerId, fromKeyboard)}
                />
            ) : null}
        </>
    );
};
