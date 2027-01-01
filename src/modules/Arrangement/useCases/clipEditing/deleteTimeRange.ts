import { executeUserAppAction } from '#/modules/Command/useCases';

export async function deleteTimeRange(
    startBeat: number,
    endBeat: number,
    trackIds: readonly string[]
): Promise<boolean> {
    let committed = false;
    await executeUserAppAction(
        {
            type: 'deleteTime',
            payload: {
                startBeat,
                endBeat,
                trackIds: [...trackIds],
            },
        },
        {
            source: 'manual',
            onCommitted: () => {
                committed = true;
            },
        }
    );
    return committed;
}
