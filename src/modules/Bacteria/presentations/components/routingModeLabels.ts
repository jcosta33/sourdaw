import { type BacteriaRoutingMode } from '../../models/BacteriaPatch';

export const ROUTING_MODE_LABELS: Record<BacteriaRoutingMode, string> = {
    serial: 'Serial',
    parallel: 'Parallel',
    'mid-side': 'Mid/side',
};
