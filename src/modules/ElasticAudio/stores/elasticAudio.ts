import { createStore } from '#/infra/store/createStore';

export type ElasticEditorTool = 'select' | 'add-marker' | 'remove-marker' | 'lock-marker';

export type ElasticAudioState = {
    openClipId: string | null;
    tool: ElasticEditorTool;
    selectedMarkerIds: string[];
    redetectingClipId: string | null;
};

export const defaultElasticAudioState: ElasticAudioState = {
    openClipId: null,
    tool: 'select',
    selectedMarkerIds: [],
    redetectingClipId: null,
};

export const elasticAudioStore = createStore<ElasticAudioState>({
    initialData: defaultElasticAudioState,
});
