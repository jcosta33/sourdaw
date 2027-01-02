import { type ReactElement } from 'react';

import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

type InviteCodeRowProps = {
    value: string;
    copied: boolean;
    onCopy: () => void;
    className?: string;
};

const SVG_COPY_PATH = 'M5.6 5.6H13.2V13.2H5.6ZM3.8 10.4H2.8V2.8H10.4V3.8';
const SVG_CHECK_PATH = 'M2.8 8.4 6.4 12 13.2 4.4';

export const InviteCodeRow = ({ value, copied, onCopy, className }: InviteCodeRowProps): ReactElement => {
    let displayValue = value;
    if (value.length > 40) {
        displayValue = `${value.slice(0, 40)}...`;
    }

    return (
        <div className={cn('flex items-center gap-[6px]', className)}>
            <div className="daw-recess flex h-[26px] min-w-0 flex-1 items-center rounded-[4px] px-[9px]">
                <code
                    className="min-w-0 flex-1 truncate font-sans text-xs leading-4 text-text-primary"
                    aria-label={value}
                >
                    <span aria-hidden="true">{displayValue}</span>
                </code>
            </div>
            <Button
                variant="default"
                size="sm"
                onClick={onCopy}
                className="h-[26px] shrink-0 gap-[7px] px-[10px] text-xs font-medium"
                aria-label={copied ? 'Copied invite code' : 'Copy invite code'}
            >
                <svg
                    className="block size-3.5 shrink-0 fill-none stroke-current"
                    viewBox="0 0 16 16"
                    strokeWidth={1.37}
                    strokeLinejoin="round"
                    aria-hidden="true"
                >
                    <path d={copied ? SVG_CHECK_PATH : SVG_COPY_PATH} />
                </svg>
                {copied ? 'Copied' : 'Copy'}
            </Button>
        </div>
    );
};
