/**
 * What the instrument is putting out: its voice count and the two output levels.
 */
import { type ReactElement } from 'react';

import { Row } from '#/components/layout';

import { useFermenterActiveVoiceCount } from '../hooks/useFermenterTelemetry';

import { OutputMeter } from './OutputMeter';

function ActiveVoiceCount({ deviceId }: { deviceId: string }): ReactElement {
    const count = useFermenterActiveVoiceCount(deviceId);
    return (
        <span className="text-[11px] text-text-tertiary">
            {count === undefined ? 'Voices unavailable' : `${count} ${count === 1 ? 'voice' : 'voices'}`}
        </span>
    );
}

export const OutputReadouts = ({ deviceId }: { deviceId: string }): ReactElement => (
    <Row align="center" gap={2} shrink={false} className="min-h-6">
        <ActiveVoiceCount deviceId={deviceId} />
        <OutputMeter deviceId={deviceId} />
    </Row>
);
