import { type ComponentProps, type ReactElement } from 'react';

import { type ClosedProps } from '#/components/closedProps';

type AccessibleName = { 'aria-label': string } | { 'aria-labelledby': string };

type DawHitAreaProps = ClosedProps<Omit<ComponentProps<'button'>, 'type'>> & AccessibleName;

/**
 * A press area that fills the width its parent gives and draws nothing but its focus ring; everything
 * visible is a child. The ring is a layer of its own so that positioned or opaque children cannot
 * paint over it.
 */
export const DawHitArea = (props: DawHitAreaProps): ReactElement => (
    <button
        {...props}
        type="button"
        className="relative isolate block w-full cursor-pointer rounded-[inherit] outline-none select-none [text-align:inherit] after:pointer-events-none after:absolute after:inset-0 after:z-10 after:rounded-[inherit] after:content-[''] focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ring focus-visible:after:outline-solid disabled:cursor-default"
    />
);
