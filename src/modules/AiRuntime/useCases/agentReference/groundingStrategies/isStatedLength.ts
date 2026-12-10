import { type StatedQuantity } from './readStatedQuantities';

/** Whether the quantity is a length in beats or bars, the units a musical length is stated in. */
export function isStatedLength(quantity: StatedQuantity): boolean {
    return quantity.unit === 'beat' || quantity.unit === 'bar';
}
