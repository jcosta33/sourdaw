import { pickedLocalModelStore } from '../stores/pickedLocalModelStore';

export function pickLocalModel(modelId: string): void {
    pickedLocalModelStore.set({ modelId });
}
