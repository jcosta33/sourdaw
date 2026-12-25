import { type ReactElement, type ReactNode } from 'react';

import { DawDialogBody } from '#/components/daw/DawDialogBody';
import { Row, Stack } from '#/components/layout';

import { SectionTitle } from './preferencesShared';

type PreferencesPageProps = {
    icon: ReactElement;
    title: string;
    actions?: ReactNode;
    children: ReactNode;
};

/** One page of the preferences dialog: a header that stays put above the body that scrolls. */
export const PreferencesPage = ({ icon, title, actions, children }: PreferencesPageProps): ReactElement => (
    <Stack grow className="min-w-0">
        {/* 60px centres the row on the dialog's close button, which the right padding keeps clear. */}
        <Row
            justify="between"
            gap={3}
            shrink={false}
            className="h-[60px] border-b border-shadow-edge pl-5 pr-12 shadow-[0_1px_0_var(--color-light-edge)]"
        >
            <SectionTitle icon={icon} title={title} />
            {actions ? <div className="shrink-0">{actions}</div> : null}
        </Row>

        <DawDialogBody scrollable className="min-h-0 flex-1 gap-5 p-5 [&>*]:shrink-0">
            {children}
        </DawDialogBody>
    </Stack>
);
