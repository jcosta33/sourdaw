import { executeUserAppAction } from '#/modules/Command/useCases';

export function deleteTimeRange(startBeat: number, endBeat: number, trackIds: readonly string[]): Promise<void> {
    return executeUserAppAction(
        {
            type: 'deleteTime',
            payload: {
                startBeat,
                endBeat,
                trackIds: [...trackIds],
            },
        },
        { source: 'manual' }
    );
}
