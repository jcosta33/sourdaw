import {
    ASSET_STORE,
    OWNER_AUTHORITY_STORE,
    createDurableAssetIndexedDb,
    type AssetRecord,
} from './durableAssetIndexedDb';

const indexedDb = createDurableAssetIndexedDb();

/** Replace only a corrupt, already-owned original with independently verified committed-folder bytes. */
export async function repairCommittedFolderOriginal(
    ownerId: string,
    hash: string,
    replacement: Blob,
    shouldContinue: () => boolean
): Promise<void> {
    if (!shouldContinue()) {
        throw new Error('Project replacement superseded original media repair');
    }
    if ((await indexedDb.hashBlob(replacement)) !== hash) {
        throw new Error(`Project directory original hash mismatch: ${hash}`);
    }
    if (!shouldContinue()) {
        throw new Error('Project replacement superseded original media repair');
    }
    await replaceCorruptOwnedRecord(ownerId, hash, replacement, shouldContinue);
}

async function replaceCorruptOwnedRecord(
    ownerId: string,
    hash: string,
    replacement: Blob,
    shouldContinue: () => boolean
): Promise<void> {
    const database = await indexedDb.openDurableAssetDatabase();
    const transaction = database.transaction([ASSET_STORE, OWNER_AUTHORITY_STORE], 'readwrite');
    const completion = indexedDb.awaitTransaction(transaction);
    const assets = transaction.objectStore(ASSET_STORE);
    const authorities = transaction.objectStore(OWNER_AUTHORITY_STORE);
    const assetRequest = assets.get(hash);
    const authorityRequest = authorities.get(ownerId);
    let assetReady = false;
    let authorityReady = false;
    let failure: Error | undefined;

    function abort(error: Error): void {
        failure = error;
        transaction.abort();
    }

    function startVerification(): void {
        if (!assetReady || !authorityReady) {
            return;
        }
        const asset: unknown = assetRequest.result;
        const authority: unknown = authorityRequest.result;
        if (!shouldContinue()) {
            abort(new Error('Project replacement superseded original media repair'));
            return;
        }
        if (
            authority !== undefined &&
            (!indexedDb.isOwnerAuthorityRecord(authority) ||
                authority.ownerId !== ownerId ||
                authority.canonicalOwnerId !== ownerId)
        ) {
            abort(new Error(`Collaboration asset owner authority moved: ${ownerId}`));
            return;
        }
        if (!indexedDb.isAssetRecord(asset) || asset.hash !== hash || !asset.ownerIds.includes(ownerId)) {
            abort(new Error(`Collaboration original is not owned or is corrupt: ${hash}`));
            return;
        }
        verifyLockedRecord({ asset, assets, hash, replacement, shouldContinue, abort });
    }
    assetRequest.onsuccess = () => {
        assetReady = true;
        startVerification();
    };
    authorityRequest.onsuccess = () => {
        authorityReady = true;
        startVerification();
    };
    try {
        await completion;
    } catch (error) {
        throw failure ?? error;
    }
}

function verifyLockedRecord({
    asset,
    assets,
    hash,
    replacement,
    shouldContinue,
    abort,
}: {
    asset: AssetRecord;
    assets: IDBObjectStore;
    hash: string;
    replacement: Blob;
    shouldContinue: () => boolean;
    abort: (error: Error) => void;
}): void {
    let verification:
        { status: 'pending' } | { status: 'digest'; hash: string } | { status: 'rejected'; error: unknown } = {
        status: 'pending',
    };
    void indexedDb.hashBlob(asset.blob).then(
        (value) => {
            verification = { status: 'digest', hash: value };
            return undefined;
        },
        (error: unknown) => {
            verification = { status: 'rejected', error };
            return undefined;
        }
    );
    // This transaction locks both asset and authority writers while hashing awaits.
    // A pending request keeps it active so its success callback can enqueue the put.
    function pump(): void {
        const keepAlive = assets.getKey(hash);
        keepAlive.onsuccess = () => {
            if (!shouldContinue()) {
                abort(new Error('Project replacement superseded original media repair'));
                return;
            }
            if (verification.status === 'pending') {
                pump();
                return;
            }
            if (verification.status === 'rejected') {
                abort(new Error('Collaboration original could not be verified', { cause: verification.error }));
                return;
            }
            if (verification.hash === hash) {
                return;
            }
            const put = assets.put({ ...asset, blob: new Blob([replacement], { type: asset.blob.type }) });
            put.onsuccess = () => {
                if (!shouldContinue()) {
                    abort(new Error('Project replacement superseded original media repair'));
                }
            };
        };
    }
    pump();
}
