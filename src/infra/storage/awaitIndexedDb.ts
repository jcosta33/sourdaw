/** Resolve with a request's result. An IndexedDB request's `success` fires
 * before the transaction commits (IDB 3.0 §5.6), so this is only ever used to
 * *read* — never to report a write as durable. */
export function awaitRequest<Result>(request: IDBRequest<Result>): Promise<Result> {
    return new Promise<Result>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('IDB request failed'));
    });
}

/** Resolve when the transaction has actually committed. Rejects on `error` and
 * on `abort` — a bare abort fires neither `error` nor `complete`, so an
 * `onabort`-less promise here would stay pending forever. */
export function awaitTransaction(transaction: IDBTransaction): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error ?? new Error('IDB transaction aborted'));
        transaction.onerror = () => reject(transaction.error ?? new Error('IDB transaction failed'));
    });
}
