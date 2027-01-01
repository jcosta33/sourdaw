import { type ReactElement } from 'react';

import { TriangleAlert } from 'lucide-react';

import { Row } from '#/components/layout';

/** A warning about the tail that has to stay on screen. */
export const ExportTailNotice = ({ id, text }: { id: string; text: string }): ReactElement => (
    <Row gap={2.5} align="start" shrink={false} className="text-accent-amber">
        <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />
        <span id={id} className="text-caption">
            {text}
        </span>
    </Row>
);
