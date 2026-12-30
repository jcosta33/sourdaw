import { type ReactElement } from 'react';

import { Info, TriangleAlert } from 'lucide-react';

import { Row } from '#/components/layout';

import { type TailNotice } from './exportDialogText';

export const ExportTailNotice = ({ id, notice }: { id: string; notice: TailNotice }): ReactElement => {
    const Icon = notice.clamped ? TriangleAlert : Info;
    const toneClassName = notice.clamped ? 'text-accent-amber' : 'text-text-tertiary';

    return (
        <Row gap={2.5} align="start" shrink={false} className={toneClassName}>
            <Icon className="size-4 shrink-0" aria-hidden="true" />
            <span id={id} className="text-caption">
                {notice.text}
            </span>
        </Row>
    );
};
