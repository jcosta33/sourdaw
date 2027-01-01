import { MAX_ASSET_SIZE } from '../models/CollaborationTypes';

export function exceedsAssetSizeLimit(byteLength: number): boolean {
    return byteLength > MAX_ASSET_SIZE;
}
