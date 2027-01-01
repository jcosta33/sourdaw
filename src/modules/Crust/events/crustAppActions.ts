import { type CrustPresetMetadataSnapshot, type CrustStreamingPreset } from '../models/CrustPatch';

export type CrustFactoryPresetMetadata = CrustPresetMetadataSnapshot;

export type CrustFactoryPresetAction = {
    type: 'setCrustFactoryPreset';
    payload: {
        deviceId: string;
        trackId: string;
        trackObjectId: string;
        deviceObjectId: string;
        deviceIds: readonly string[];
        presetId: string;
        before: Readonly<Record<string, number | null>>;
        after: Readonly<Record<string, number | null>>;
        beforeMetadata?: CrustFactoryPresetMetadata;
        afterMetadata?: CrustFactoryPresetMetadata;
    };
};

export type CrustStreamingPresetAction = {
    type: 'setCrustFactoryPreset';
    payload: {
        kind: 'streaming';
        deviceId: string;
        trackId: string;
        trackObjectId: string;
        deviceObjectId: string;
        deviceIds: readonly string[];
        targetId: CrustStreamingPreset;
        before: { ceiling: number | null; streamingPreset: CrustStreamingPreset | null };
        after: { ceiling: number | null; streamingPreset: CrustStreamingPreset | null };
    };
};

export type CrustPresetAction = {
    type: 'setCrustFactoryPreset';
    payload: CrustFactoryPresetAction['payload'] | CrustStreamingPresetAction['payload'];
};

declare module '#/utils/handlerContract' {
    // eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- declaration-merging target: a type alias cannot merge
    interface AppActionRegistry {
        crust: CrustPresetAction;
    }
}
