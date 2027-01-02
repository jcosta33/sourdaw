import {
    type KeyboardEvent,
    type MouseEvent,
    type PointerEvent,
    type ReactElement,
    type ReactNode,
    useEffect,
    useId,
    useRef,
    useState,
} from 'react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { DawMenuButton, DawMenuMutedRow } from '#/components/daw/DawMenuParts';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { getPlatformCapabilities, isMacPlatform } from '#/utils/platformCapabilities';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { midiLearnStore, type MidiMapping, type MidiMappingTargetType } from '../../stores/midiLearnStore';
import { findMappingsForTarget } from '../../useCases/midiLearn/findMappingsForTarget';
import { removeMapping } from '../../useCases/midiLearn/removeMapping';
import { removeMappings } from '../../useCases/midiLearn/removeMappings';
import { startMidiLearn } from '../../useCases/midiLearn/startMidiLearn';
import { stopMidiLearn } from '../../useCases/midiLearn/stopMidiLearn';

import { formatMidiMappingSummary } from './formatMidiMappingSummary';

type MixerTarget = {
    targetType: Extract<MidiMappingTargetType, 'trackGain' | 'trackPan'>;
    trackId: string;
};

type MenuPosition = { x: number; y: number };

const CONTROL_SELECTOR = '[role="spinbutton"], [role="slider"]';

/** A right press, or a Mac's Ctrl press: it asks for the menu and must not move the level. */
function isMenuPress(event: PointerEvent): boolean {
    return event.button === 2 || (event.ctrlKey && isMacPlatform());
}

/** A field for a typed value keeps the browser's own menu, for paste. */
function isTextField(target: EventTarget): boolean {
    return target instanceof HTMLInputElement && target.type === 'text';
}

function findControl(area: HTMLElement, target: EventTarget): HTMLElement | null {
    const pressed = target instanceof Element ? target.closest<HTMLElement>(CONTROL_SELECTOR) : null;
    return pressed ?? area.querySelector<HTMLElement>(CONTROL_SELECTOR);
}

/** Where the menu is open, and the presses and keys on the control's area that open it. */
function useControlMenu() {
    const [position, setPosition] = useState<MenuPosition | null>(null);

    // The control takes focus before the menu does, so that closing the menu hands focus back to it.
    const openOn = (area: HTMLElement, target: EventTarget, pointer?: MenuPosition): void => {
        const control = findControl(area, target);
        if (control === null || position !== null) {
            return;
        }
        control.focus();
        const box = control.getBoundingClientRect();
        setPosition(pointer ?? { x: box.left, y: box.bottom });
    };

    const areaProps = {
        onPointerDownCapture: (event: PointerEvent<HTMLElement>): void => {
            if (isMenuPress(event) && !isTextField(event.target)) {
                event.preventDefault();
            }
        },
        onContextMenu: (event: MouseEvent<HTMLElement>): void => {
            if (isTextField(event.target)) {
                return;
            }
            event.preventDefault();
            openOn(event.currentTarget, event.target, { x: event.clientX, y: event.clientY });
        },
        // A Mac has no context-menu key, and Chrome there raises no `contextmenu` event for Shift+F10.
        onKeyDown: (event: KeyboardEvent<HTMLElement>): void => {
            const asksForMenu = event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey);
            if (!asksForMenu) {
                return;
            }
            // Stops the browser raising its own `contextmenu` event for the same press.
            event.preventDefault();
            openOn(event.currentTarget, event.target);
        },
    };

    return { position, areaProps, close: (): void => setPosition(null) };
}

type MidiLearnMenuProps = {
    label: string;
    position: MenuPosition;
    target: MixerTarget;
    mappings: readonly MidiMapping[];
    isLearning: boolean;
    onClose: () => void;
};

const MidiLearnMenu = ({
    label,
    position,
    target,
    mappings,
    isLearning,
    onClose,
}: MidiLearnMenuProps): ReactElement => {
    const menuRef = useRef<HTMLDivElement>(null);
    const reasonId = useId();
    useContextMenuDismiss(menuRef, onClose);

    const { hasMidiInput, degradations } = getPlatformCapabilities();
    const reason = new Map(degradations.map((entry) => [entry.feature, entry.message])).get('midi-input');
    const reasonReference = reason ? reasonId : undefined;

    useEffect(() => {
        const menu = menuRef.current;
        if (!menu) {
            return;
        }
        const focused = document.activeElement;
        if (focused !== null && focused !== document.body) {
            return;
        }
        const firstEnabled = menu.querySelector<HTMLElement>(
            '[role="menuitem"]:not(:disabled):not([aria-disabled="true"])'
        );
        (firstEnabled ?? menu).focus({ preventScroll: true });
    });

    const run = (command: () => void): void => {
        onClose();
        command();
    };

    return (
        <DawContextMenuSurface
            ref={menuRef}
            aria-label={`${label} MIDI Learn`}
            aria-describedby={reasonReference}
            x={position.x}
            y={position.y}
            xClampOffset={264}
            yClampOffset={120}
            className="max-w-64"
            onClose={onClose}
            onContextMenu={(event) => event.preventDefault()}
        >
            {isLearning ? (
                <DawMenuButton role="menuitem" onClick={() => run(stopMidiLearn)}>
                    Stop MIDI Learn
                </DawMenuButton>
            ) : (
                <DawMenuButton
                    role="menuitem"
                    disabled={!hasMidiInput}
                    aria-describedby={reasonReference}
                    onClick={() => run(() => startMidiLearn(target))}
                >
                    MIDI Learn
                </DawMenuButton>
            )}
            {mappings.map((mapping) => (
                <DawMenuButton key={mapping.id} role="menuitem" onClick={() => run(() => removeMapping(mapping.id))}>
                    Remove {formatMidiMappingSummary([mapping])}
                </DawMenuButton>
            ))}
            {mappings.length >= 2 ? (
                <DawMenuButton
                    role="menuitem"
                    onClick={() => run(() => removeMappings(mappings.map((mapping) => mapping.id)))}
                >
                    Remove all
                </DawMenuButton>
            ) : null}
            {reason ? <DawMenuMutedRow id={reasonId}>{reason}</DawMenuMutedRow> : null}
        </DawContextMenuSurface>
    );
};

function areMidiMappingsEqual(a: readonly MidiMapping[], b: readonly MidiMapping[]): boolean {
    if (a.length !== b.length) {
        return false;
    }
    return a.every((mapping, index) => {
        const other = b[index];
        return (
            other !== undefined &&
            mapping.id === other.id &&
            mapping.channel === other.channel &&
            mapping.cc === other.cc
        );
    });
}

/** The short text mappings or a running learn shows, and the words that name them; `null` when there is neither. */
function readMappingStatus(mappings: readonly MidiMapping[], isLearning: boolean) {
    if (isLearning) {
        return { text: 'Listening…', spoken: 'MIDI Learn: Listening…' };
    }
    const [first] = mappings;
    if (mappings.length === 1 && first) {
        return { text: `CC ${first.cc}`, spoken: `MIDI CC ${first.cc}, channel ${first.channel + 1}` };
    }
    if (mappings.length >= 2) {
        const spokenList = mappings
            .map((mapping) => `MIDI CC ${String(mapping.cc)}, channel ${String(mapping.channel + 1)}`)
            .join('; ');
        return {
            text: `${String(mappings.length)} controls`,
            spoken: `${String(mappings.length)} controls: ${spokenList}`,
        };
    }
    return null;
}

type MidiLearnContextMenuProps = MixerTarget & {
    /** Names the control in the accessible names of the menu and of the mapping text. */
    label: string;
    className?: string;
    /** Draws the control, described by `describedBy`, with `mappingStatus` where it is to be read. */
    children: (learn: { describedBy: string; mappingStatus: ReactNode }) => ReactNode;
};

/** Offers MIDI Learn on the control inside it, from a right-click, Shift+F10 or the context-menu key. */
export const MidiLearnContextMenu = ({
    targetType,
    trackId,
    label,
    className,
    children,
}: MidiLearnContextMenuProps): ReactElement => {
    const hintId = useId();
    const statusId = useId();
    const detailsId = useId();
    const target: MixerTarget = { targetType, trackId };
    const mappings = useStoreSelector(midiLearnStore, () => findMappingsForTarget(target), areMidiMappingsEqual);
    const isLearning = useStoreSelector(
        midiLearnStore,
        (state) =>
            state?.isLearning === true &&
            state.learningTarget?.targetType === targetType &&
            state.learningTarget.trackId === trackId
    );
    const menu = useControlMenu();

    const status = readMappingStatus(mappings, isLearning);
    let describedBy = hintId;
    let mappingStatus: ReactNode = null;
    let multiMappingDetails: ReactNode = null;
    if (status) {
        if (!isLearning && mappings.length >= 2) {
            describedBy = `${hintId} ${detailsId}`;
            multiMappingDetails = (
                <span id={detailsId} hidden>
                    {status.spoken}
                </span>
            );
        } else {
            describedBy = `${hintId} ${statusId}`;
        }
        mappingStatus = (
            <output
                id={statusId}
                aria-label={`${label} ${status.spoken}`}
                className="whitespace-nowrap text-[11px] leading-[14px] tabular-nums text-text-secondary"
            >
                {status.text}
            </output>
        );
    }

    return (
        <>
            <div role="presentation" className={className} {...menu.areaProps}>
                {children({ describedBy, mappingStatus })}
                <span id={hintId} hidden>
                    MIDI Learn menu: right-click or press Shift+F10.
                </span>
                {multiMappingDetails}
            </div>
            {menu.position ? (
                <MidiLearnMenu
                    label={label}
                    position={menu.position}
                    target={target}
                    mappings={mappings}
                    isLearning={isLearning}
                    onClose={menu.close}
                />
            ) : null}
        </>
    );
};
