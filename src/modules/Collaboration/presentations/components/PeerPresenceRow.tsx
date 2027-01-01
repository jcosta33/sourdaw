import { type CSSProperties, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

import { type CollaborationStatusDot } from '../helpers/collaborationPanelModel';

type PeerPresenceRowProps = {
    name: string;
    color: string;
    subtitle: string;
    wireVariant: 'live' | 'wait' | 'off';
    statusDot?: CollaborationStatusDot;
    statusLabel?: string;
    onRemove?: () => void;
};

type PeerColorStyle = CSSProperties & {
    '--peer-color': string;
};

const WIRE_CLASS_NAMES: Record<PeerPresenceRowProps['wireVariant'], string | undefined> = {
    live: undefined,
    wait: 'collab-wire-wait',
    off: 'collab-wire-off',
};

const STATUS_DOT_CLASS_NAMES: Record<CollaborationStatusDot, string> = {
    live: 'collab-st-live',
    open: 'collab-st-open',
    work: 'collab-st-work',
    bad: 'collab-st-bad',
    none: 'collab-st-none',
};

const SVG_CLOSE_PATH = 'M4 4 12 12M12 4 4 12';

export const PeerPresenceRow = ({
    name,
    color,
    subtitle,
    wireVariant,
    statusDot,
    statusLabel,
    onRemove,
}: PeerPresenceRowProps): ReactElement => {
    const peerColorStyle: PeerColorStyle = { '--peer-color': color };
    const statusClassName = statusDot ? STATUS_DOT_CLASS_NAMES[statusDot] : undefined;
    const hideStatusOnHover = onRemove ? 'transition-opacity group-hover:opacity-0 group-focus-within:opacity-0' : '';
    const positionRemoveButton = statusLabel ? 'absolute top-0 right-0' : '';

    return (
        <li className={cn('group', WIRE_CLASS_NAMES[wireVariant])} style={peerColorStyle}>
            <div className="min-w-0">
                <p className="truncate text-sm leading-[18px] font-normal text-text-primary">{name}</p>
                <p className="truncate text-[11px] leading-[15px] text-text-tertiary">{subtitle}</p>
            </div>
            <div className="relative flex items-start justify-end">
                {statusLabel && statusClassName ? (
                    <span
                        className={cn(
                            'collab-st text-xs leading-[18px] text-text-primary',
                            statusClassName,
                            hideStatusOnHover
                        )}
                    >
                        {statusLabel}
                    </span>
                ) : null}
                {onRemove ? (
                    <button
                        type="button"
                        onClick={onRemove}
                        aria-label={`Remove ${name}`}
                        title={`Remove ${name}`}
                        className={cn(
                            'grid size-[22px] shrink-0 cursor-pointer place-items-center rounded-[4px]',
                            'text-text-tertiary opacity-0 transition-opacity hover:text-text-primary',
                            'focus-visible:opacity-100 focus-visible:outline-1 focus-visible:outline-offset-2',
                            'focus-visible:outline-border-focus group-hover:opacity-100 group-focus-within:opacity-100',
                            positionRemoveButton
                        )}
                    >
                        <svg
                            className="block size-3.5 shrink-0 fill-none stroke-current"
                            viewBox="0 0 16 16"
                            strokeWidth={1.37}
                            strokeLinejoin="round"
                            aria-hidden="true"
                        >
                            <path d={SVG_CLOSE_PATH} />
                        </svg>
                    </button>
                ) : null}
            </div>
        </li>
    );
};
