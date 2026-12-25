import { type ReactElement, type RefObject } from 'react';

import { createPortal } from 'react-dom';

import { Check } from 'lucide-react';

import { DawSwatchRow } from '#/components/daw/DawSwatchRow';
import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';

import { type Track } from '../../../../models/TrackViewTypes';
import { type ChannelStripActions } from '../../../hooks/useChannelStripActions';
import { useTracks } from '../../../hooks/useTracks';
import { MixerPopupLabel, MixerPopupMenu, MixerPopupOption, MixerPopupSeparator } from '../MixerPopupMenu';

type MenuAct = (fn: () => void) => () => void;

type MenuOptionsProps = {
    track: Track;
    actions: ChannelStripActions;
    act: MenuAct;
};

function StripVerbOptions({ track, actions, act }: MenuOptionsProps): ReactElement {
    const isVca = track.kind === 'vca';
    return (
        <>
            <MixerPopupOption role="menuitem" onClick={act(actions.toggleMute)}>
                {track.muted ? 'Unmute' : 'Mute'}
            </MixerPopupOption>
            <MixerPopupOption role="menuitem" onClick={act(() => actions.toggleSolo(true))}>
                {track.soloed ? 'Unsolo' : 'Solo'}
            </MixerPopupOption>
            {isVca ? null : (
                <>
                    <MixerPopupOption role="menuitem" onClick={act(actions.toggleSoloSafeFlag)}>
                        {track.soloSafe ? 'Disable Solo Safe' : 'Solo Safe'}
                    </MixerPopupOption>
                    <MixerPopupOption role="menuitem" onClick={act(actions.toggleArm)}>
                        {track.armed ? 'Disarm' : 'Arm for Recording'}
                    </MixerPopupOption>
                </>
            )}
        </>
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
                    className="text-muted-foreground"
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
    position: { x: number; y: number };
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
    // The strip sits in the bottom dock, which is `contain: strict`: a fixed menu inside it would be placed from the
    // dock's corner instead of the pointer. The portal draws it on the body, as DawContextMenuSurface does.
    return createPortal(
        <MixerPopupMenu
            ref={menuRef}
            position="fixed"
            className="max-h-[70vh] overflow-y-auto"
            style={{ left: position.x, top: position.y }}
            role="menu"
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
        </MixerPopupMenu>,
        document.body
    );
};
