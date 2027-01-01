import { type ReactElement } from 'react';

import { BROWSER_SENTENCE_CLASS_NAME } from '#/components/daw/DawBrowserRow';

type EmptyStateProps = {
    message: string;
};

export const EmptyState = ({ message }: EmptyStateProps): ReactElement => (
    <p className={BROWSER_SENTENCE_CLASS_NAME}>{message}</p>
);
