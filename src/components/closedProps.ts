/**
 * Props of a shared component that owns its own look. The `never` entries also refuse a spread
 * object that carries styling, which leaving the keys out of the type would let through.
 */
export type ClosedProps<Props> = Omit<Props, 'className' | 'style'> & { className?: never; style?: never };
