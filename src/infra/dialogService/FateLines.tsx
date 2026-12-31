import { type ReactElement } from 'react';

import { DialogDescription } from '#/components/ui/dialog';
import { type ConfirmFate } from '#/utils/Notification/notificationEventBus';

const NAMES_LISTED = 3;

function joinNames(names: string[]): string {
    const last = names.at(-1) ?? '';
    const others = names.slice(0, -1);
    if (others.length === 0) {
        return last;
    }
    return `${others.join(', ')} and ${last}`;
}

/**
 * A line to a name, each cut to the column, and the rest counted, so that neither a long name nor a long list
 * fills the window. A screen reader hears every name.
 */
const RemovedNames = ({ names }: { names: NonNullable<ConfirmFate['removes']['names']> }): ReactElement => {
    const counted = names.length - NAMES_LISTED;

    return (
        <span className="relative block">
            <b aria-hidden="true" className="block text-text-primary">
                {names.slice(0, NAMES_LISTED).map(({ id, name }) => (
                    <span key={id} className="block truncate">
                        {name}
                    </span>
                ))}
                {counted > 0 ? <span className="block">and {counted} more</span> : null}
            </b>
            <span className="sr-only">{joinNames(names.map(({ name }) => name))}</span>
        </span>
    );
};

const RemovedThing = ({ what }: { what: string }): ReactElement => (
    <b className="line-clamp-2 text-text-primary">{what}</b>
);

const QuietLine = ({ text }: { text: string }): ReactElement => (
    <span className="block text-xs leading-[17px] text-text-tertiary">{text}</span>
);

/** What goes and whether it comes back, in the same two places on every question that costs something. */
export const FateLines = ({ fate }: { fate: ConfirmFate }): ReactElement => (
    <DialogDescription
        asChild
        className="mt-[14px] grid max-h-[50dvh] grid-cols-[76px_minmax(0,1fr)] gap-y-[10px] overflow-y-auto text-[13px] leading-[18px] text-text-secondary"
    >
        <dl>
            <dt className="text-text-tertiary">Removes</dt>
            <dd>
                {fate.removes.names ? (
                    <RemovedNames names={fate.removes.names} />
                ) : (
                    <RemovedThing what={fate.removes.what} />
                )}
                {fate.removes.detail ? <QuietLine text={fate.removes.detail} /> : null}
            </dd>
            {fate.alsoRemoves ? (
                <dd className="col-start-2">
                    <RemovedThing what={fate.alsoRemoves.what} />
                    {fate.alsoRemoves.detail ? <QuietLine text={fate.alsoRemoves.detail} /> : null}
                </dd>
            ) : null}
            <dt className="text-text-tertiary">Undo</dt>
            <dd>
                <b className="text-text-primary">{fate.undo}</b>
            </dd>
        </dl>
    </DialogDescription>
);
