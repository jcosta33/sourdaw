import { type ReactElement } from 'react';

import { Stack } from '#/components/layout';

import { type TempoEditorState } from '../hooks/useTempoEditorState';

import { TempoChangeRow } from './TempoChangeRow';
import { TempoMapAddRow } from './TempoMapAddRow';

export const TempoMapList = ({ time }: { time: TempoEditorState }): ReactElement => (
    <section aria-label="Tempo map editor" className="mt-2 border-t border-border pt-2">
        <h4 className="mb-1.5 text-xs font-semibold text-foreground">Tempo map</h4>
        {time.tempoMap.changes.length === 0 ? (
            <p className="py-2 text-center text-xs text-muted-foreground">No tempo changes</p>
        ) : (
            <Stack gap={0.5} className="max-h-40 overflow-y-auto">
                {time.tempoMap.changes.map((change) => (
                    <TempoChangeRow key={change.id} time={time} change={change} />
                ))}
            </Stack>
        )}
        <TempoMapAddRow time={time} />
    </section>
);
