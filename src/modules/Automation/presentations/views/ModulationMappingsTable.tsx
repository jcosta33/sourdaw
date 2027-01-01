import { type ReactElement } from 'react';

import { MappingRow } from './MappingRow';
import { type MappingTableRow } from './modulationMatrixDestinations';

type ModulationMappingsTableProps = {
    rows: MappingTableRow[];
};

export const ModulationMappingsTable = ({ rows }: ModulationMappingsTableProps): ReactElement | null => {
    if (rows.length === 0) {
        return null;
    }
    return (
        <table className="w-full border-collapse">
            <thead>
                <tr className="border-b border-border-hairline bg-surface-inset text-left">
                    <th className="px-3 py-1.5 text-[9px] font-semibold uppercase tracking-wider text-muted-foreground">
                        Source
                    </th>
                    <th className="px-3 py-1.5 text-[9px] font-semibold uppercase tracking-wider text-muted-foreground">
                        Destination
                    </th>
                    <th className="px-3 py-1.5 text-[9px] font-semibold uppercase tracking-wider text-muted-foreground">
                        Amount
                    </th>
                    <th className="px-3 py-1.5 text-right text-[9px] font-semibold uppercase tracking-wider text-muted-foreground">
                        Remove
                    </th>
                </tr>
            </thead>
            <tbody>
                {rows.map((row) => (
                    <MappingRow
                        key={`${row.modulator.id}:${row.mapping.targetTrackId}:${row.mapping.targetDeviceId}:${row.mapping.targetParamId}`}
                        modulator={row.modulator}
                        mapping={row.mapping}
                        destination={row.destination}
                    />
                ))}
            </tbody>
        </table>
    );
};
