import { type ReactElement } from 'react';

import { Stack } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

import { TEMPO_MAP_GUTTER_CLASS_NAME } from '../helpers/tempoMapColumnsClassName';
import { type TempoEditorState } from '../hooks/useTempoEditorState';

import { TempoChangeRow } from './TempoChangeRow';
import { TempoMapAddRow } from './TempoMapAddRow';

export const TempoMapList = ({ time }: { time: TempoEditorState }): ReactElement => (
    <section aria-label="Tempo map editor" className="mt-2 border-t border-border pt-2">
        <h4 className="mb-1.5 text-xs font-semibold text-foreground">Tempo map</h4>
        {time.tempoMap.changes.length === 0 ? (
            <p className="px-1.5 py-1 text-xs leading-5 text-muted-foreground">No tempo changes</p>
        ) : (
            <Stack gap={0.5} className={cn('max-h-40 overflow-y-auto', TEMPO_MAP_GUTTER_CLASS_NAME)}>
                {time.tempoMap.changes.map((change) => (
                    <TempoChangeRow key={change.id} time={time} change={change} />
                ))}
            </Stack>
        )}
        <TempoMapAddRow time={time} />
    </section>
);
