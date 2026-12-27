import { type CSSProperties, type HTMLAttributes, type ReactElement, type ReactNode, type Ref } from 'react';

import { Stack } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

type DawPanelSurfaceProps = HTMLAttributes<HTMLDivElement> & {
    as?: 'div' | 'aside';
    tone?: 'base' | 'dock' | 'tray';
    style?: CSSProperties;
    children: ReactNode;
    ref?: Ref<HTMLDivElement>;
};

const TONE_CLASS_NAMES: Record<NonNullable<DawPanelSurfaceProps['tone']>, string> = {
    base: 'h-full bg-surface-base',
    dock: 'border-t border-border-soft bg-surface-base shadow-elevation-inset',
    tray: 'contain-strict border-l border-border-hairline bg-surface-tray',
};

export const DawPanelSurface = ({
    as = 'div',
    tone = 'base',
    className,
    children,
    ...props
}: DawPanelSurfaceProps): ReactElement => (
    <Stack as={as} shrink={tone === 'base'} className={cn(TONE_CLASS_NAMES[tone], className)} {...props}>
        {children}
    </Stack>
);
