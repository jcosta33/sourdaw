import { type ReactElement } from 'react';

import { EyeOff } from 'lucide-react';

type HiddenChannelBadgeProps = {
    hidden: boolean;
    trackId: string;
    screenReaderOnly?: boolean;
};

export const HiddenChannelBadge = ({
    hidden,
    trackId,
    screenReaderOnly = false,
}: HiddenChannelBadgeProps): ReactElement | null => {
    if (!hidden) {
        return null;
    }
    return (
        <span
            className={screenReaderOnly ? 'sr-only' : 'shrink-0 text-text-tertiary'}
            data-testid={`channel-hidden-${trackId}`}
        >
            <EyeOff aria-hidden="true" className="size-[11px]" />
            <span className="sr-only">Hidden</span>
        </span>
    );
};
