import { type ReactElement } from 'react';

import { Row } from '#/components/layout';

export type CrumbsStatus = {
    label: string;
    tone: 'plain' | 'danger' | 'record';
};

const TONE_CLASS_NAMES: Record<CrumbsStatus['tone'], string> = {
    plain: '',
    danger: 'text-state-danger',
    record: 'text-state-record',
};

type CrumbsScreenStatusProps = {
    /** Null leaves the status region mounted with no word in it. */
    status: CrumbsStatus | null;
    activeVoices: number;
};

function describeVoiceCount(count: number): string {
    return count === 1 ? '1 voice' : `${count} voices`;
}

export const CrumbsScreenStatus = ({ status, activeVoices }: CrumbsScreenStatusProps): ReactElement => (
    <Row
        role="group"
        aria-label="Status"
        gap={3}
        className="absolute top-[10px] right-3 text-[11px] leading-[14px] text-screen-label"
    >
        {activeVoices > 0 ? <span>{describeVoiceCount(activeVoices)}</span> : null}
        <span role="status" className={TONE_CLASS_NAMES[status?.tone ?? 'plain']}>
            {status?.label}
        </span>
    </Row>
);
