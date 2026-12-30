import { type ReactNode } from 'react';

import { cn } from '#/utils/Styles/cn';

type DawUnlitWindowProps = {
    /** What the screen says, centred on the middle sheet. */
    children: ReactNode;
    /** The strip a desktop window is dragged by, which takes the place of the top margin. */
    titleStrip?: ReactNode;
};

const SHEET = 'daw-panel-surface rounded-lg';
const SIDE_SHEET = cn(SHEET, 'row-span-2 max-lg:hidden [@media(max-height:719px)]:hidden');

/** The main window with nothing lit: the sheets of the workspace, empty but for one message. */
export const DawUnlitWindow = ({ children, titleStrip }: DawUnlitWindowProps) => (
    <div className="flex h-full min-h-0 w-full flex-col gap-1.5 bg-surface-app px-1.5 pt-1.5 has-[>[data-title-strip]]:pt-0">
        {titleStrip}
        <div aria-hidden className={cn(SHEET, 'h-[38px] shrink-0 [@media(max-height:719px)]:hidden')} />
        <div aria-hidden className={cn(SHEET, 'h-[58px] shrink-0 [@media(max-height:719px)]:hidden')} />
        <div className="grid min-h-0 flex-1 overflow-y-auto grid-cols-[222px_minmax(0,1fr)_252px] grid-rows-[minmax(min-content,1fr)_minmax(0,297px)] gap-1.5 max-lg:grid-cols-1 max-lg:grid-rows-1 [@media(max-height:719px)]:grid-cols-1 [@media(max-height:719px)]:grid-rows-1">
            <div aria-hidden className={SIDE_SHEET} />
            <div className={cn(SHEET, 'flex min-h-0 min-w-0 flex-col overflow-y-auto')}>
                <div className="m-auto flex w-full flex-col items-center p-4 text-center">{children}</div>
            </div>
            <div aria-hidden className={SIDE_SHEET} />
            <div aria-hidden className={cn(SHEET, 'col-start-2 max-lg:hidden [@media(max-height:719px)]:hidden')} />
        </div>
        <div aria-hidden className="h-[26px] shrink-0" />
    </div>
);
