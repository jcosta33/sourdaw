import { useStore } from '#/infra/store/useStore';
import { autoSaveHealthStore, type AutoSaveHealthState } from '#/modules/CrdtDocument/stores';

export type AutoSaveFailureState = Extract<AutoSaveHealthState, { status: 'failing' }>;

const HEALTHY_AUTO_SAVE_HEALTH: AutoSaveHealthState = { status: 'healthy' };

export const useAutoSaveHealth = (): AutoSaveHealthState => useStore(autoSaveHealthStore, HEALTHY_AUTO_SAVE_HEALTH);
