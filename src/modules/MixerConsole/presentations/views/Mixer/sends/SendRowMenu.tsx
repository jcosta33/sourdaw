import { type ReactElement, type RefObject } from 'react';

import { Check } from 'lucide-react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';

import { containContextMenuRequest, type StripMenuAnchor } from '../expandedChannelStrip/menuKeyboard';
import { MixerPopupOption } from '../MixerPopupMenu';

type SendRowMenuProps = {
    busName: string;
    isPreFader: boolean;
    position: StripMenuAnchor;
    menuRef: RefObject<HTMLDivElement | null>;
    onTogglePreFader: () => void;
    onClose: () => void;
};

/** A send row's own menu. It opens in a portal, and its events must not reach the strip it came from. */
export const SendRowMenu = ({
    busName,
    isPreFader,
    position,
    menuRef,
    onTogglePreFader,
    onClose,
}: SendRowMenuProps): ReactElement => (
    <DawContextMenuSurface
        ref={menuRef}
        x={position.x}
        y={position.y}
        anchorY="auto"
        onClose={onClose}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        onContextMenu={containContextMenuRequest}
        className="min-w-[160px]"
        aria-label={`Send to ${busName} actions`}
    >
        <MixerPopupOption
            role="menuitemcheckbox"
            aria-checked={isPreFader}
            leadingContent={isPreFader ? <Check className="size-3" /> : undefined}
            onClick={() => {
                onTogglePreFader();
                onClose();
            }}
        >
            Pre-fader
        </MixerPopupOption>
    </DawContextMenuSurface>
);
