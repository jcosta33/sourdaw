import { type KeyboardEvent, type MouseEvent, type ReactElement, useRef, useState } from 'react';

import { Slider } from '#/components/ui/slider';
import { logger } from '#/infra/logger/appLogger';
import { commitSendEdit, commitSendLevel, compileSendPreFaderAction } from '#/modules/Arrangement/useCases';
import { setSend as previewSend } from '#/modules/Routing/useCases';
import { levelToSendPosition, sendPositionToLevel } from '#/utils/audioLevelLaw';
import { cn } from '#/utils/Styles/cn';

import { type Track } from '../../../../models/TrackViewTypes';
import { containContextMenuRequest, isContextMenuKey } from '../expandedChannelStrip/menuKeyboard';
import { useStripMenu } from '../expandedChannelStrip/useStripMenu';

import { printSendLevel, readSendLevel } from './sendLevelText';
import { SendRowMenu } from './SendRowMenu';

type SendState = Track['sends'][number];

/**
 * One send-level gesture: previews on the engine while it moves and commits one
 * action when it ends. The Slider ends every gesture in one commit, including
 * one the browser abandons or a row unmounted mid-drag; this hook orders those
 * commits, so a step taken before the previous one lands is guarded on the
 * level that one wrote, and the row shows the latest committed level until it
 * lands.
 */
const useSendLevelGesture = (trackId: string, busId: string, send: SendState | undefined) => {
    const [localLevel, setLocalLevel] = useState<number | null>(null);
    const latestCommitRef = useRef<Promise<void> | null>(null);

    // The row keeps showing the committed level until the last commit
    // settles: an earlier one settling must not drop a later step's level.
    const commit = (committed: number): void => {
        setLocalLevel(committed);
        const pending = commitSendLevel(trackId, busId, committed);
        latestCommitRef.current = pending;
        const clearLocalLevel = (): void => {
            if (latestCommitRef.current === pending) {
                setLocalLevel(null);
            }
        };
        void pending.then(clearLocalLevel, (error: unknown) => {
            logger.error(new Error('Send level commit failed', { cause: error }));
            clearLocalLevel();
        });
    };

    const preview = (next: number): void => {
        setLocalLevel(next);
        previewSend(trackId, busId, next, send?.preFader ?? false);
    };
    return { level: localLevel ?? send?.level ?? 0, preview, commit };
};

type SendRowTextProps = {
    busName: string;
    isPreFader: boolean;
    isOff: boolean;
    levelText: string;
    onLevelDoubleClick: (event: MouseEvent<HTMLSpanElement>) => void;
};

/**
 * The name and level written over the row. They take the pointer themselves, so a press on either sets no level,
 * and the rest of the row presses and drags the bar beneath.
 */
const SendRowText = ({ busName, isPreFader, isOff, levelText, onLevelDoubleClick }: SendRowTextProps): ReactElement => (
    <span
        className={cn(
            'pointer-events-none absolute inset-x-0 top-0 z-10 flex items-center justify-between gap-1',
            'text-[11px] leading-[14px] select-none'
        )}
    >
        <span
            className={cn(
                'pointer-events-auto flex min-w-0 gap-1 group-hover/send:text-text-primary',
                isOff ? 'text-choice-idle' : 'text-text-secondary'
            )}
        >
            <span className="min-w-0 truncate">{busName}</span>
            {isPreFader ? <span className="shrink-0 text-text-tertiary">Pre</span> : null}
        </span>
        <span
            className={cn(
                'pointer-events-auto shrink-0 tabular-nums',
                isOff ? 'text-choice-idle' : 'text-text-primary'
            )}
            onDoubleClick={onLevelDoubleClick}
        >
            {levelText}
        </span>
    </span>
);

type SendSliderProps = {
    busName: string;
    level: number;
    onPreview: (level: number) => void;
    onCommit: (level: number) => void;
};

/**
 * The row's bar. A drag or a key moves it along the send control's travel. A typed level is written as it stands,
 * not rounded to a step of that travel.
 */
const SendSlider = ({ busName, level, onPreview, onCommit }: SendSliderProps): ReactElement => {
    const isOff = level <= 0;
    const levelText = printSendLevel(level);

    const writeTyped = (text: string, openedText: string): void => {
        // Left as it opened, the text writes nothing: it is rounded, and the level may have moved since.
        if (text === openedText) {
            return;
        }
        const typed = readSendLevel(text);
        if (typed !== null) {
            onPreview(typed);
            onCommit(typed);
        }
    };

    return (
        <Slider
            look="bar"
            off={isOff}
            value={[Math.round(levelToSendPosition(level))]}
            defaultValue={[0]}
            onValueChange={([position]) => {
                if (position !== undefined) {
                    onPreview(sendPositionToLevel(position));
                }
            }}
            onValueCommit={([position]) => {
                if (position !== undefined) {
                    onCommit(sendPositionToLevel(position));
                }
            }}
            max={100}
            step={1}
            aria-label={`Send to ${busName}`}
            aria-valuetext={isOff ? levelText : `${levelText} dB`}
            typedText={{ print: () => levelText, write: writeTyped }}
            // The box for a typed level sits in the thumb's wrapper, which has to paint over the name and level.
            className="[&>span:has([data-pending-edit])]:z-20"
            // The bar lies under the name and level.
            trackClassName="mt-[17px] self-start"
        />
    );
};

type SendRowProps = {
    trackId: string;
    bus: Track;
    send: SendState | undefined;
};

/**
 * One bus a strip may send to. A row with a send has a menu, opened by right-click, the context menu key or
 * Shift+F10; a row without one has nothing to offer there, and keeps the strip's own menu from opening over it.
 */
export const SendRow = ({ trackId, bus, send }: SendRowProps): ReactElement => {
    const gesture = useSendLevelGesture(trackId, bus.id, send);
    const menu = useStripMenu();
    const isPreFader = send?.preFader ?? false;

    // A send that goes takes its menu with it. Left open, the menu would come back with the send.
    if (!send && menu.position) {
        menu.close();
    }

    const openMenuFromPointer = (event: MouseEvent<HTMLDivElement>): void => {
        // The box for a typed level keeps the browser's own menu, for paste.
        if (event.target instanceof HTMLInputElement) {
            event.stopPropagation();
            return;
        }
        if (!send) {
            containContextMenuRequest(event);
            return;
        }
        // The menu hands focus back to whatever held it, so the send takes it first.
        event.currentTarget.querySelector<HTMLElement>('[role="slider"]')?.focus();
        menu.openAtPointer(event);
    };

    const openMenuFromKey = (event: KeyboardEvent<HTMLDivElement>): void => {
        if (!isContextMenuKey(event)) {
            return;
        }
        containContextMenuRequest(event);
        if (send) {
            const bounds = event.currentTarget.getBoundingClientRect();
            menu.openAt({ x: bounds.left, y: bounds.bottom, keyboardOpen: true });
        }
    };

    // The slider opens its typed box for a double click of its own, so one on the level is handed to it.
    const openTypedLevel = (event: MouseEvent<HTMLSpanElement>): void => {
        event.stopPropagation();
        const slider = event.currentTarget.closest('[role="group"]')?.querySelector('[role="slider"]');
        slider?.dispatchEvent(
            new window.MouseEvent('dblclick', { bubbles: true, metaKey: event.metaKey, ctrlKey: event.ctrlKey })
        );
    };

    const togglePreFader = (current: SendState): void => {
        void commitSendEdit(compileSendPreFaderAction(trackId, bus.id, current));
    };

    return (
        <div
            role="group"
            aria-label={isPreFader ? `${bus.name}, pre-fader` : bus.name}
            title={send ? `${bus.name}, right-click for more actions` : bus.name}
            className="group/send relative isolate h-[26px] shrink-0"
            onContextMenu={openMenuFromPointer}
            onKeyDown={openMenuFromKey}
        >
            <SendRowText
                busName={bus.name}
                isPreFader={isPreFader}
                isOff={gesture.level <= 0}
                levelText={printSendLevel(gesture.level)}
                onLevelDoubleClick={openTypedLevel}
            />
            <SendSlider
                busName={bus.name}
                level={gesture.level}
                onPreview={gesture.preview}
                onCommit={gesture.commit}
            />
            {send && menu.position ? (
                <SendRowMenu
                    busName={bus.name}
                    isPreFader={send.preFader}
                    position={menu.position}
                    menuRef={menu.menuRef}
                    onTogglePreFader={() => togglePreFader(send)}
                    onClose={menu.close}
                />
            ) : null}
        </div>
    );
};
