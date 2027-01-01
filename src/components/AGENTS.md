# src/components — Agent Guidelines

Shared UI design system. `ui/` holds shadcn/Radix primitives ("new-york" style, neutral base,
lucide icons; `components.json`), `layout/` holds layout primitives behind a barrel `index.ts`, and
`daw/` holds DAW-specific controls plus the canvas-drawn DSP-curve displays under `visualizers/`.

## Hard rules (deps **error**)

- No **direct** business-store or use-case import, and no **transitive** reach of use cases. Data
  arrives via props and hooks; parent views wire the stores.
- Components stay presentation-pure. Domain logic belongs to the owning module.

## Conventions

- Merge classes with `cn()` (`src/utils/Styles/cn.ts` — clsx + tailwind-merge).
- Style `ui/` primitives through CVA variants. Do not pile Tailwind utilities onto
  `Button`, `Input`, or other `ui/` primitives at the call site. Add a variant or a
  named wrapper instead of `className="h-8 px-3 …"`.
- A device's surface styles live in `src/styles/main.css` as `<device>-faceplate`,
  `<device>-window` and, where the editor has tabs, `<device>-tab-active`, never beside the
  component.
- Colocate every component's spec in its `__tests__/`.
- Generated shadcn components go under `ui/`; `components.json` aliases resolve there and to
  `src/utils`.
