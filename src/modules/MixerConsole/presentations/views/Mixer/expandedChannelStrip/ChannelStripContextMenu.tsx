import { type ReactElement, type RefObject } from 'react';

import { DawSwatchButton } from '#/components/daw/DawSwatchButton';
import { Row } from '#/components/layout';
import { getVcaGroups } from '#/modules/Arrangement/useCases';
import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';

import { type Track } from '../../../../models/TrackViewTypes';
import { type ChannelStripActions } from '../../../hooks/useChannelStripActions';
import { MixerPopupLabel, MixerPopupMenu, MixerPopupOption, MixerPopupSeparator } from '../MixerPopupMenu';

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
            <MixerPopupOption role="menuitem" onClick={act(actions.toggleSoloSafeFlag)}>
                {track.soloSafe ? 'Disable Solo Safe' : 'Solo Safe'}
            </MixerPopupOption>
            <MixerPopupOption role="menuitem" onClick={act(actions.toggleArm)}>
                {track.armed ? 'Disarm' : 'Arm for Recording'}
            </MixerPopupOption>
        </>
    );
}

function StripColorOptions({ track, actions, act }: MenuOptionsProps): ReactElement {
    return (
        <>
            <MixerPopupSeparator />
            <MixerPopupLabel>Color</MixerPopupLabel>
            <Row align="stretch" gap={1} className="px-3 py-1">
                {TRACK_COLOR_PRESETS.map((context) => (
                    <DawSwatchButton
                        key={context}
                        color={context}
                        active={context === track.color}
                        onClick={act(() => actions.setColor(context))}
                        aria-label="Set color"
                    />
                ))}
            </Row>
        </>
    );
}

function StripVcaOptions({ track, actions, act }: MenuOptionsProps): ReactElement {
    return (
        <>
            <MixerPopupSeparator />
            <MixerPopupLabel>VCA Group</MixerPopupLabel>
            {getVcaGroups().map((group) => (
                <MixerPopupOption
                    key={group.id}
                    active={track.vcaGroupId === group.id}
                    role="menuitem"
                    onClick={act(() => actions.toggleVca(group.id))}
                >
                    {track.vcaGroupId === group.id ? `✓ ${group.name}` : group.name}
                </MixerPopupOption>
            ))}
            <MixerPopupOption role="menuitem" onClick={act(actions.createVcaAndAssign)}>
                + New VCA Group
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
    return (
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
        </MixerPopupMenu>
    );
};
