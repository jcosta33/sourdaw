import { type CSSProperties, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

type PresenceLabelProps = {
    name: string;
    color: string;
    edge: 'top' | 'bottom';
    left: number;
};

type PresenceLabelStyle = CSSProperties & {
    '--presence-color': string;
};

export const PresenceLabel = ({ name, color, edge, left }: PresenceLabelProps): ReactElement => {
    const labelStyle: PresenceLabelStyle = {
        left: `${left}px`,
        '--presence-color': color,
    };

    return (
        <div
            className={cn(
                'absolute bg-[color:color-mix(in_oklab,var(--presence-color)_82%,#000)]',
                'px-[5px] text-[11px] leading-[15px] font-medium whitespace-nowrap text-white',
                edge === 'top' ? 'top-0 rounded-br-[3px]' : 'bottom-0 rounded-tr-[3px]'
            )}
            style={labelStyle}
        >
            {name}
        </div>
    );
};
