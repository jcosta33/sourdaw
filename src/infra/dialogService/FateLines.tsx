import { type ReactElement } from 'react';

import { DialogDescription } from '#/components/ui/dialog';
import { type ConfirmFate } from '#/utils/Notification/notificationEventBus';

/** What goes and whether it comes back, in the same two places on every question that costs something. */
export const FateLines = ({ fate }: { fate: ConfirmFate }): ReactElement => (
    <DialogDescription
        asChild
        className="mt-[14px] grid max-h-[50dvh] grid-cols-[76px_minmax(0,1fr)] gap-y-[10px] overflow-y-auto text-[13px] leading-[18px] text-text-secondary"
    >
        <dl>
            <dt className="text-text-tertiary">Removes</dt>
            <dd>
                <b className="block text-text-primary">{fate.removes.what}</b>
                {fate.removes.detail ? (
                    <span className="block text-xs leading-[17px] text-text-tertiary">{fate.removes.detail}</span>
                ) : null}
            </dd>
            <dt className="text-text-tertiary">Undo</dt>
            <dd>
                <b className="text-text-primary">{fate.undo}</b>
            </dd>
        </dl>
    </DialogDescription>
);
