import { type ReactElement, type RefObject, useEffect } from 'react';

import { Check } from 'lucide-react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { DawSwatchRow } from '#/components/daw/DawSwatchRow';
import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';

import { type Track } from '../../../../models/TrackViewTypes';
import { type ChannelStripActions } from '../../../hooks/useChannelStripActions';
import { useTracks } from '../../../hooks/useTracks';
import { MixerPopupLabel, MixerPopupOption, MixerPopupSeparator } from '../MixerPopupMenu';

import { focusFirstMenuItem, handleMenuArrowKeys, type StripMenuAnchor } from './menuKeyboard';

type MenuAct = (fn: () => void) => () => void;

type MenuOptionsProps = {
    track: Track;
    actions: ChannelStripActions;
    act: MenuAct;
};

function StripVerbOptions({ track, actions, act }: MenuOptionsProps): ReactElement {
    return (
        <>
            <MixerPopupOption role="menuitem" onClick={act(actions.toggleMute)}>
                {track.muted ? 'Unmute' : 'Mute'}
            </MixerPopupOption>
            <MixerPopupOption role="menuitem" onClick={act(() => actions.toggleSolo(true))}>
                {track.soloed ? 'Unsolo' : 'Solo'}
            </MixerPopupOption>
            <StripSignalOptions track={track} actions={actions} act={act} />
        </>
    );
}

/** Solo safe, arm and monitoring: a VCA passes no audio and has none of them. */
function StripSignalOptions({ track, actions, act }: MenuOptionsProps): ReactElement | null {
    if (track.kind === 'vca') {
        return null;
    }
    return (
        <>
            <MixerPopupOption role="menuitem" onClick={act(actions.toggleSoloSafeFlag)}>
                {track.soloSafe ? 'Disable Solo Safe' : 'Solo Safe'}
            </MixerPopupOption>
            <StripCheckOption label="Arm" checked={track.armed} onClick={act(actions.toggleArm)} />
            {track.kind === 'audio' ? (
                <StripCheckOption
                    label="Input Monitoring"
                    checked={track.inputMonitoring === 'on'}
                    onClick={act(actions.toggleMonitoring)}
                />
            ) : null}
        </>
    );
}

export function StripCheckOption({
    label,
    checked,
    onClick,
}: {
    label: string;
    checked: boolean;
    onClick: () => void;
}): ReactElement {
    return (
        <MixerPopupOption
            role="menuitemcheckbox"
            aria-checked={checked}
            active={checked}
            leadingContent={checked ? <Check className="size-3" /> : null}
            onClick={onClick}
        >
            {label}
        </MixerPopupOption>
    );
}

function StripColorOptions({ track, actions, act }: MenuOptionsProps): ReactElement {
    return (
        <>
            <MixerPopupSeparator />
            <MixerPopupLabel>Color</MixerPopupLabel>
            <div className="pl-[26px] pr-2 pt-1 pb-1.5">
                <DawSwatchRow
                    colors={TRACK_COLOR_PRESETS.map((color) => ({ value: color, label: 'Set color' }))}
                    value={track.color}
                    onChange={(color) => act(() => actions.setColor(color))()}
                />
            </div>
        </>
    );
}

function StripVcaOptions({ track, actions, act }: MenuOptionsProps): ReactElement | null {
    const { tracks } = useTracks();
    if (track.kind === 'master' || track.kind === 'vca') {
        return null;
    }
    const vcaTracks = tracks.filter((candidate) => candidate.kind === 'vca');
    return (
        <>
            <MixerPopupSeparator />
            <MixerPopupLabel>VCA</MixerPopupLabel>
            {vcaTracks.map((vca) => (
                <MixerPopupOption
                    key={vca.id}
                    active={track.vcaGroupId === vca.id}
                    role="menuitemcheckbox"
                    aria-checked={track.vcaGroupId === vca.id}
                    leadingContent={track.vcaGroupId === vca.id ? <Check className="size-3" /> : null}
                    onClick={act(() => actions.toggleVca(vca.id))}
                >
                    {vca.name}
                </MixerPopupOption>
            ))}
            <MixerPopupOption role="menuitem" onClick={act(actions.createVcaAndAssign)}>
                + New VCA Track
            </MixerPopupOption>
            {track.vcaGroupId ? (
                <MixerPopupOption
                    role="menuitem"
                    className="text-muted-foreground focus-visible:text-muted-foreground"
                    onClick={act(actions.removeFromVca)}
                >
                    Remove from VCA
                </MixerPopupOption>
            ) : null}
        </>
    );
}

type ChannelStripContextMenuProps = {
    track: Track;
    actions: ChannelStripActions;
    position: StripMenuAnchor;
    menuRef: RefObject<HTMLDivElement | null>;
    onClose: () => void;
    onRename: () => void;
};

export const ChannelStripContextMenu = ({
    track,
    actions,
    position,
    menuRef,
    onClose,
    onRename,
}: ChannelStripContextMenuProps): ReactElement => {
    const act: MenuAct = (fn) => () => {
        fn();
        onClose();
    };
    // The surface has taken the focus by now, and remembers the strip to give it back to.
    useEffect(() => {
        if (position.keyboardOpen) {
            focusFirstMenuItem(menuRef.current);
        }
    }, [position, menuRef]);
    return (
        <DawContextMenuSurface
            ref={menuRef}
            x={position.x}
            y={position.y}
            anchorY="auto"
            onClose={onClose}
            onClick={(event) => event.stopPropagation()}
            onContextMenu={(event) => event.stopPropagation()}
            onKeyDown={handleMenuArrowKeys}
            className="min-w-[160px]"
            role="menu"
            aria-label={`${track.name} channel actions`}
        >
            <StripVerbOptions track={track} actions={actions} act={act} />
            <MixerPopupSeparator />
            <MixerPopupOption role="menuitem" onClick={act(onRename)}>
                Rename…
            </MixerPopupOption>
            <StripColorOptions track={track} actions={actions} act={act} />
            <StripVcaOptions track={track} actions={actions} act={act} />
            <MixerPopupSeparator />
            <MixerPopupOption role="menuitem" tone="danger" onClick={act(actions.removeWithConfirm)}>
                Remove Channel
            </MixerPopupOption>
        </DawContextMenuSurface>
    );
};
