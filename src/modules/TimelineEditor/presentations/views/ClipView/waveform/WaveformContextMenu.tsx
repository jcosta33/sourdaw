import { type MouseEvent, type ReactElement, type RefObject, useEffect, useRef, useState } from 'react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { Button } from '#/components/ui/button';
import { DisabledFeatureWrapper } from '#/components/ui/disabled-feature-wrapper';
import { handleAiDenoiseClip } from '#/modules/AiGeneration/useCases';
import { disableWarp, enableWarp } from '#/modules/Arrangement/useCases';
import { audioToMidi } from '#/modules/AudioAnalysis/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { isDesktopRuntime } from '#/utils/desktopRuntime';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { cn } from '#/utils/Styles/cn';
import { READABLE_WHEN_UNAVAILABLE_CLASS_NAME } from '#/utils/Styles/readableText';
import { menuBtnClass, menuSepClass } from '#/utils/UI/contextMenuStyles';
import { isDomNode } from '#/utils/UI/domRealm';

import { type WaveformMenu, type WaveformMenuPosition } from './waveformModel';

// An AI row keeps its own tone while it is acted on.
const AI_ROW_CLASS_NAME =
    'justify-between text-[var(--color-accent-lavender)] hover:bg-accent hover:text-[var(--color-accent-lavender)] focus-visible:text-[var(--color-accent-lavender)]';

type WaveformMenuAction = () => void | Promise<void>;
type RunWaveformMenuAction = (action: WaveformMenuAction) => () => void;

type WaveformMenuTrack = {
    id: string;
    clips: { id: string }[];
};

type WaveformClipMenuActionsProps = {
    clipId: string;
    runMenuAction: RunWaveformMenuAction;
};

type WaveformAiMenuActionsProps = {
    clipId: string;
    audioBufferId: string | undefined;
    tracks: WaveformMenuTrack[];
    runMenuAction: RunWaveformMenuAction;
};

type WaveformWarpMenuActionProps = {
    clipId: string;
    warpEnabled: boolean;
    runMenuAction: RunWaveformMenuAction;
};

type WaveformContextMenuProps = {
    menu: WaveformMenuPosition;
    menuRef: RefObject<HTMLDivElement | null>;
    clipId: string;
    audioBufferId: string | undefined;
    warpEnabled: boolean;
    tracks: WaveformMenuTrack[];
    onClose: () => void;
};

export const useWaveformContextMenu = (): {
    menu: WaveformMenu;
    menuRef: RefObject<HTMLDivElement | null>;
    openContextMenu: (event: MouseEvent<HTMLElement>) => void;
    closeContextMenu: () => void;
} => {
    const [menu, setMenu] = useState<WaveformMenu>(null);
    const menuRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!menu) {
            return undefined;
        }
        const targetDoc = menuRef.current?.ownerDocument ?? document;
        const dismiss = (event: globalThis.MouseEvent) => {
            if (menuRef.current && isDomNode(event.target) && !menuRef.current.contains(event.target)) {
                setMenu(null);
            }
        };
        const esc = (event: globalThis.KeyboardEvent) => {
            if (event.key === 'Escape') {
                setMenu(null);
            }
        };
        // Not mousedown: a press that keeps the focus where it is sends none.
        targetDoc.addEventListener('pointerdown', dismiss);
        targetDoc.addEventListener('keydown', esc);
        return () => {
            targetDoc.removeEventListener('pointerdown', dismiss);
            targetDoc.removeEventListener('keydown', esc);
        };
    }, [menu]);
    const openContextMenu = (event: MouseEvent<HTMLElement>): void => {
        event.preventDefault();
        setMenu({ x: event.clientX, y: event.clientY });
    };
    const closeContextMenu = (): void => {
        setMenu(null);
    };
    return { menu, menuRef, openContextMenu, closeContextMenu };
};

const WaveformClipMenuActions = ({ clipId, runMenuAction }: WaveformClipMenuActionsProps): ReactElement => (
    <>
        <Button
            variant="bare"
            size="bare"
            type="button"
            className={cn(menuBtnClass, 'hover:bg-accent')}
            role="menuitem"
            onClick={runMenuAction(() => {
                void executeUserAppAction({ type: 'normalizeClip', payload: { clipId } });
            })}
        >
            Normalize
        </Button>
        <Button
            variant="bare"
            size="bare"
            type="button"
            className={cn(menuBtnClass, 'hover:bg-accent')}
            role="menuitem"
            onClick={runMenuAction(() => {
                void executeUserAppAction({ type: 'reverseClip', payload: { clipId } });
            })}
        >
            Reverse
        </Button>
    </>
);

const WaveformAiMenuActions = ({
    clipId,
    audioBufferId,
    tracks,
    runMenuAction,
}: WaveformAiMenuActionsProps): ReactElement => (
    <>
        <DisabledFeatureWrapper
            disabled={!isDesktopRuntime()}
            reason="AI Denoise requires the Sourdaw desktop app."
            className="w-full flex"
        >
            {(disabled) => (
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    className={cn(menuBtnClass, AI_ROW_CLASS_NAME)}
                    role="menuitem"
                    disabled={disabled}
                    onClick={runMenuAction(() => {
                        if (!audioBufferId) {
                            notifyUser('Denoise unavailable — clip has no audio buffer', 'error');
                            return;
                        }
                        void handleAiDenoiseClip(clipId).catch(() => {
                            notifyUser('Audio denoise failed', 'error');
                        });
                    })}
                >
                    <span>AI Denoise</span>
                    {/* While the entry can't be used, the badge is what says why. */}
                    <span
                        className={cn(
                            'text-[9px] border border-current rounded px-1 ml-2',
                            disabled ? READABLE_WHEN_UNAVAILABLE_CLASS_NAME : 'opacity-60'
                        )}
                    >
                        {isDesktopRuntime() ? 'Desktop' : 'Web'}
                    </span>
                </Button>
            )}
        </DisabledFeatureWrapper>
        <Button
            variant="bare"
            size="bare"
            type="button"
            className={cn(menuBtnClass, AI_ROW_CLASS_NAME)}
            role="menuitem"
            onClick={runMenuAction(async () => {
                const track = tracks.find((candidate) => candidate.clips.some((clip) => clip.id === clipId));
                if (track) {
                    const converted = await audioToMidi({ clipId, trackId: track.id });
                    if (!converted) {
                        notifyUser('Audio to MIDI conversion failed', 'error');
                    }
                }
            })}
        >
            <span>AI Audio → MIDI</span>
            <span className="text-[9px] opacity-60 border border-current rounded px-1 ml-2">DSP</span>
        </Button>
    </>
);

const WaveformWarpMenuAction = ({ clipId, warpEnabled, runMenuAction }: WaveformWarpMenuActionProps): ReactElement => (
    <>
        <div className={menuSepClass} />
        <Button
            variant="bare"
            size="bare"
            type="button"
            className={cn(menuBtnClass, 'hover:bg-accent')}
            role="menuitem"
            onClick={runMenuAction(() => {
                if (warpEnabled) {
                    void disableWarp(clipId);
                } else {
                    void enableWarp(clipId);
                }
            })}
        >
            {warpEnabled ? 'Disable Warp' : 'Enable Warp'}
        </Button>
    </>
);

export const WaveformContextMenu = ({
    menu,
    menuRef,
    clipId,
    audioBufferId,
    warpEnabled,
    tracks,
    onClose,
}: WaveformContextMenuProps): ReactElement => {
    const runMenuAction: RunWaveformMenuAction = (action) => () => {
        void action();
        onClose();
    };
    return (
        <DawContextMenuSurface
            ref={menuRef}
            x={menu.x}
            y={menu.y}
            onClose={onClose}
            className="min-w-[160px]"
            role="menu"
        >
            <WaveformClipMenuActions clipId={clipId} runMenuAction={runMenuAction} />
            <WaveformAiMenuActions
                clipId={clipId}
                audioBufferId={audioBufferId}
                tracks={tracks}
                runMenuAction={runMenuAction}
            />
            <WaveformWarpMenuAction clipId={clipId} warpEnabled={warpEnabled} runMenuAction={runMenuAction} />
        </DawContextMenuSurface>
    );
};
