/**
 * Owners whose detach-then-destroy is in flight.
 *
 * `create` refuses to parent a new editor to one of these: `detachOpenEditors`
 * snapshots labels once, so a late child would miss the drain and then take
 * CloseImmediately from `owner.destroy()`. Crash recovery parents to the
 * replacement window instead, which is not in this set.
 */
export const ownersInTeardown = new WeakSet<object>();
