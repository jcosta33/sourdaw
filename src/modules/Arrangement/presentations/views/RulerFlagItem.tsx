import { type ReactElement } from 'react';

import { isMacPlatform } from '#/utils/platformCapabilities';
import { keepFocusOnPress } from '#/utils/UI/keepFocusOnPress';

import { type Marker } from '../../models/Marker';

import { type RulerFlag } from './rulerFlagLayout';
import { RulerMarkerFlag } from './RulerMarkerFlag';
import { RulerMarkerNameField } from './RulerMarkerNameField';
import { FLAG_REACH_PX } from './useMarkerFlagFocus';
import { type useMarkerFlagKeyboard } from './useMarkerFlagKeyboard';
import { type RulerMarkerFlagsModel } from './useRulerMarkerFlags';

/** The width the name field's `w-36` gives it. */
const NAME_FIELD_WIDTH = 144;

type RulerFlagItemProps = {
    flag: RulerFlag;
    marker: Marker;
    /** The flag's accessible name: the marker and where it stands. */
    label: string;
    model: RulerMarkerFlagsModel;
    keyboard: Pick<
        ReturnType<typeof useMarkerFlagKeyboard>,
        'registerButton' | 'handleFocus' | 'holdFocus' | 'releaseFocusOnBlur' | 'handleKeyDown' | 'finishRename'
    >;
    /** Asks for the marker's menu where the pointer is. */
    onPointerMenu: (markerId: string, x: number, y: number) => void;
    /** A press on a flag turned into its menu, so whatever the ruler armed from the same press is off. */
    onPressTakenByMenu: () => void;
};

/** One flag with its pointer gestures, and its name field while it is being named. */
export const RulerFlagItem = ({
    flag,
    marker,
    label,
    model,
    keyboard,
    onPointerMenu,
    onPressTakenByMenu,
}: RulerFlagItemProps): ReactElement => {
    const { tabStopId, viewWidth, drag, longPress, editingId } = model;
    const isNaming = editingId === flag.id;

    return (
        <>
            <RulerMarkerFlag
                flag={flag}
                ref={keyboard.registerButton(flag.id)}
                tabIndex={flag.id === tabStopId ? 0 : -1}
                aria-label={label}
                onFocus={() => keyboard.handleFocus(flag, marker)}
                // Its menu and name field claim the focus again as they take it.
                onBlur={keyboard.releaseFocusOnBlur}
                onKeyDown={(event) => keyboard.handleKeyDown(event, marker)}
                onPointerDown={(event) => {
                    event.stopPropagation();
                    longPress.start(event, ({ clientX, clientY }) => {
                        drag.cancel();
                        onPressTakenByMenu();
                        onPointerMenu(marker.id, clientX, clientY);
                    });
                }}
                onMouseDown={(event) => {
                    if (longPress.swallowEmulatedPress(event)) {
                        return;
                    }
                    const isSecondary = event.button !== 0 || (event.ctrlKey && isMacPlatform());
                    keepFocusOnPress(event);
                    // A press takes no focus, but Tab lands on the pressed flag later.
                    model.setActiveId(flag.id);
                    // With Shift it is the ruler's: a loop is drawn from beats markers stand on.
                    if (event.shiftKey && !isSecondary) {
                        return;
                    }
                    // Any other press on a flag is never a seek, a scrub or a loop.
                    event.stopPropagation();
                    if (isSecondary || isNaming) {
                        return;
                    }
                    drag.start(event.clientX, marker);
                }}
                onDoubleClick={(event) => {
                    event.stopPropagation();
                    if (!event.shiftKey && !longPress.hasFired()) {
                        model.startRename(marker.id, false);
                    }
                }}
                onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    // A pen or finger still being held arms a drag too; its menu wins over it.
                    if (drag.isDragging() && !longPress.isWaiting()) {
                        return;
                    }
                    longPress.settle();
                    drag.cancel();
                    onPressTakenByMenu();
                    onPointerMenu(marker.id, event.clientX, event.clientY);
                }}
            />
            {isNaming ? (
                <RulerMarkerNameField
                    name={marker.name}
                    left={Math.max(0, Math.min(flag.poleX + FLAG_REACH_PX, viewWidth - NAME_FIELD_WIDTH))}
                    onFocus={() => keyboard.holdFocus(marker.id)}
                    onDone={(name, focusStayed) => keyboard.finishRename(marker, name, focusStayed)}
                />
            ) : null}
        </>
    );
};
