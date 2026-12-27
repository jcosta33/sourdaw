import { type ReactElement } from 'react';

import { Row } from '#/components/layout';

import { plural } from './elasticEditorPanelModel';

type ElasticEditorDetailStripProps = {
    counts: { transient: number; user: number; locked: number };
    detectionStatus: string;
};

export const ElasticEditorDetailStrip = ({ counts, detectionStatus }: ElasticEditorDetailStripProps): ReactElement => (
    <Row
        justify="between"
        gap={3}
        className="border-t border-border/40 px-3 py-1 text-[10px] text-muted-foreground"
        data-testid="elastic-detail-strip"
    >
        <span>
            {counts.transient} transient{plural(counts.transient)}, {counts.user} user, {counts.locked} locked
        </span>
        <span role="status">{detectionStatus}</span>
        <span className="text-[9px] opacity-70">T: transient tool · G: quantize · Delete: remove selected</span>
    </Row>
);
