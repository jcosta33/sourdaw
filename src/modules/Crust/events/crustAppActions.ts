import { type CrustStreamingPreset } from '../models/CrustPatch';

export type CrustFactoryPresetMetadata = {
    presetName: string | null;
    streamingPreset: CrustStreamingPreset | null;
};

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

declare module '#/utils/handlerContract' {
    // eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- declaration-merging target: a type alias cannot merge
    interface AppActionRegistry {
        crust: CrustFactoryPresetAction;
    }
}
