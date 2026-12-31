import { type ReactElement, useRef, useState } from 'react';

import { DawHitArea } from '#/components/daw/DawHitArea';
import { Slider } from '#/components/ui/slider';
import { commitSendEdit, commitSendLevel, compileSendPreFaderAction } from '#/modules/Arrangement/useCases';
import { setSend as previewSend } from '#/modules/Routing/useCases';
import { dbToGain, formatGainDb, levelToSendPosition, sendPositionToLevel } from '#/utils/audioLevelLaw';
import { cn } from '#/utils/Styles/cn';

import { type Track } from '../../../models/TrackViewTypes';

import { claimRemoveKey } from './claimRemoveKey';
import { keepLevelOnMenuPress, SendMenu, useSendMenu } from './SendMenu';

type SendState = Track['sends'][number];

type SendRowProps = {
    rowKey: string;
    trackId: string;
    bus: Track;
    send: SendState;
    /** The row's key while focus is in it or its menu, `null` when focus leaves. */
    onFocusChange: (rowKey: string | null) => void;
};

/**
 * Sends read out in decibels, matching the control law (FX-7). A percentage of
 * a linear amplitude is not a level a mixing engineer can act on: "50%" is
 * -6 dB, not half as loud.
 */
function formatSendLevel(level: number): string {
    return `${formatGainDb(level)} dB`;
}

/** Typed decibels as the row reads them, `-inf` or `-∞` being silence; `null` for anything else. */
function parseSendDb(text: string): number | null {
    // A decimal comma and a typographic minus say the same figure.
    const figure = text
        .trim()
        .replace(/\s*db$/i, '')
        .replace(',', '.')
        .replace(/^\u2212/, '-');
    if (/^-\s*(?:∞|inf)$/i.test(figure)) {
        return Number.NEGATIVE_INFINITY;
    }
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(figure)) {
        return null;
    }
    return Number(figure);
}

/** The slider counts in control travel, so its typed-value box is read and written in decibels here. */
function sendTypedText(level: number) {
    return {
        print: (): string => formatGainDb(level),
        read: (text: string, openedText: string): number | null => {
            // Left as it opened, the text must write nothing: it is rounded, and the level may have moved since.
            if (text === openedText) {
                return null;
            }
            const db = parseSendDb(text);
            if (db === null) {
                return null;
            }
            return levelToSendPosition(dbToGain(db));
        },
    };
}

/**
 * One send-level gesture: previews on the engine while it moves and commits one
 * action when it ends. The Slider ends every gesture in one commit, including
 * one the browser abandons or a row unmounted mid-drag; this hook orders those
 * commits, so a step taken before the previous one lands is guarded on the
 * level that one wrote, and the row shows the latest committed level until it
 * lands.
 */
const useSendLevelGesture = (trackId: string, busId: string, send: SendState) => {
    const [localLevel, setLocalLevel] = useState<number | null>(null);
    const latestCommitRef = useRef<Promise<void> | null>(null);

    // The slider keeps showing the committed level until the last commit
    // settles: an earlier one settling must not drop a later step's level.
    const commit = (committed: number): void => {
        setLocalLevel(committed);
        const pending = commitSendLevel(trackId, busId, committed);
        latestCommitRef.current = pending;
        void pending.finally(() => {
            if (latestCommitRef.current === pending) {
                setLocalLevel(null);
            }
        });
    };

    const preview = (next: number): void => {
        setLocalLevel(next);
        previewSend(trackId, busId, next, send.preFader);
    };
    return { level: localLevel ?? send.level, preview, commit };
};

type PreFaderKeyProps = {
    busName: string;
    isPreFader: boolean;
    /** The row's menu is drawn outside the row, so focus in it is not focus in the row. */
    isMenuOpen: boolean;
    onToggle: () => void;
};

/**
 * A pre-fader send says so at rest. A post-fader one shows its key only when
 * the row is pointed at, holds focus or has its menu open, where it stays in the
 * tab order.
 */
const PreFaderKey = ({ busName, isPreFader, isMenuOpen, onToggle }: PreFaderKeyProps): ReactElement => (
    <span
        className={cn(
            '-my-px shrink-0 rounded-micro',
            !isPreFader &&
                !isMenuOpen &&
                'opacity-0 group-hover/send:opacity-100 group-focus-within/send:opacity-100 [@media(hover:none)]:opacity-100'
        )}
    >
        <DawHitArea
            onClick={onToggle}
            aria-label={`Toggle send to ${busName} ${isPreFader ? 'post' : 'pre'}-fader`}
            title={isPreFader ? 'Pre-fader (click for post)' : 'Post-fader (click for pre)'}
        >
            <span className="block min-w-9 px-1 text-[11px] leading-[18px] text-text-tertiary hover:text-text-primary">
                {isPreFader ? 'Pre' : 'Post'}
            </span>
        </DawHitArea>
    </span>
);

type SendSliderProps = {
    busName: string;
    level: number;
    onPreview: (level: number) => void;
    onCommit: (level: number) => void;
};

const SendSlider = ({ busName, level, onPreview, onCommit }: SendSliderProps): ReactElement => (
    <div className="flex h-[18px] items-center">
        <Slider
            value={[Math.round(levelToSendPosition(level))]}
            onValueChange={([value]) => {
                if (value === undefined) {
                    return;
                }
                onPreview(sendPositionToLevel(value));
            }}
            onValueCommit={([value]) => {
                if (value === undefined) {
                    return;
                }
                onCommit(sendPositionToLevel(value));
            }}
            onPointerDown={keepLevelOnMenuPress}
            max={100}
            step={1}
            aria-label={`Send to ${busName}`}
            aria-valuetext={formatSendLevel(level)}
            typedText={sendTypedText(level)}
            className="w-full"
        />
    </div>
);

export const SendRow = ({ rowKey, trackId, bus, send, onFocusChange }: SendRowProps): ReactElement => {
    const gesture = useSendLevelGesture(trackId, bus.id, send);
    const menu = useSendMenu();

    const togglePreFader = (): void => {
        void commitSendEdit(compileSendPreFaderAction(trackId, bus.id, send));
    };

    return (
        <div
            role="group"
            aria-label={bus.name}
            data-send-row={rowKey}
            className="group/send flex min-w-0 flex-col gap-[5px]"
            onContextMenu={menu.openAtPointer}
            onKeyDown={(event) => {
                // A send has no removal here, so the key does nothing.
                claimRemoveKey(event);
                menu.openFromKeyboard(event);
            }}
            onFocus={() => onFocusChange(rowKey)}
            onBlur={() => onFocusChange(null)}
        >
            <div className="flex min-w-0 items-center">
                <span className="min-w-0 truncate text-xs leading-4 text-text-primary" title={bus.name}>
                    {bus.name}
                </span>
                <PreFaderKey
                    busName={bus.name}
                    isPreFader={send.preFader}
                    isMenuOpen={menu.position !== null}
                    onToggle={togglePreFader}
                />
                <span className="ml-auto shrink-0 whitespace-nowrap pl-1.5 text-[11px] leading-[14px] tabular-nums text-text-secondary">
                    {formatSendLevel(gesture.level)}
                </span>
            </div>
            <SendSlider
                busName={bus.name}
                level={gesture.level}
                onPreview={gesture.preview}
                onCommit={gesture.commit}
            />
            {menu.position ? (
                <SendMenu
                    label={`Send to ${bus.name}`}
                    position={menu.position}
                    isPreFader={send.preFader}
                    onTogglePreFader={togglePreFader}
                    onClose={menu.close}
                />
            ) : null}
        </div>
    );
};
