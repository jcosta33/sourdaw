import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

import { CRUMBS_KEYS } from '../helpers/describeCrumbsKeys';

const LANE_PERCENT = 100 / 16;

type CrumbsKeyboardProps = {
    /** The key that is playing, counting from C2; null at rest. */
    litKey: number | null;
};

/** A scale under the screen, not a control. */
export const CrumbsKeyboard = ({ litKey }: CrumbsKeyboardProps): ReactElement => (
    <div
        aria-hidden="true"
        className="absolute inset-x-0 top-[303px] h-[70px] overflow-hidden bg-screen-key-gap text-[11px] leading-[14px]"
    >
        {CRUMBS_KEYS.white.map(({ index, left, width, name }) => (
            <div
                key={index}
                data-key={index}
                data-lit={index === litKey ? '' : undefined}
                className={cn(
                    'absolute inset-y-0 flex items-end justify-center pb-[8px]',
                    index === litKey
                        ? 'bg-screen-crumbs text-screen-key-name-lit'
                        : 'bg-screen-key-white text-screen-key-name'
                )}
                style={{
                    left: `calc(${left * LANE_PERCENT}% + 0.75px)`,
                    width: `calc(${width * LANE_PERCENT}% - 1.5px)`,
                }}
            >
                {name}
            </div>
        ))}
        {CRUMBS_KEYS.black.map((index) => (
            <div
                key={index}
                data-key={index}
                data-lit={index === litKey ? '' : undefined}
                className={cn(
                    'absolute top-0 h-[38px]',
                    index === litKey ? 'bg-screen-crumbs' : 'bg-screen-key-black'
                )}
                style={{ left: `calc(${index * LANE_PERCENT}% + 2.5px)`, width: `calc(${LANE_PERCENT}% - 5px)` }}
            />
        ))}
    </div>
);
