import { type ReactElement, type ReactNode } from 'react';

import { DawDialogBody } from '#/components/daw/DawDialogBody';
import { Row, Stack } from '#/components/layout';

type PreferencesPageProps = {
    title: string;
    actions?: ReactNode;
    children: ReactNode;
};

/** One page of the preferences dialog: a title row that stays put above the body that scrolls. */
export const PreferencesPage = ({ title, actions, children }: PreferencesPageProps): ReactElement => (
    <Stack grow className="min-h-0 min-w-0">
        {/* The padding centres the row on the dialog's close button and keeps clear of it. */}
        <Row
            justify="between"
            gap={3}
            shrink={false}
            className="h-[62px] pt-[19px] pr-[54px] pb-[17px] pl-8 @max-[640px]:h-auto @max-[640px]:justify-end @max-[640px]:px-4 @max-[640px]:pt-0 @max-[640px]:pb-2"
        >
            <h2 className="truncate text-xl leading-[26px] text-text-primary @max-[640px]:sr-only">{title}</h2>
            {actions ? <div className="shrink-0">{actions}</div> : null}
        </Row>

        <DawDialogBody
            scrollable
            className="mb-4 min-h-0 flex-1 gap-5 px-8 pt-0 pb-3 @max-[640px]:px-4 [&>*]:shrink-0"
        >
            {children}
        </DawDialogBody>
    </Stack>
);
