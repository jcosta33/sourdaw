---
type: spec
id: SPEC-plugin-identity
title: Plugin visual identity
status: in-progress
owner: The Sourdaw team
sources:
    - self
---

# Plugin visual identity

## Intent

Give every premium device its own drawing and accent on the shared industrial-dark
surfaces, so a user can tell two apart at a glance while the family stays cohesive. A
premium device is a built-in device with its own editor panel
(`src/modules/WorkspaceShell/models/DevicePanelByDeviceType.ts`). Stock devices should share
one look: a recessed item with a small warm-metal icon and a one-line description, with no
gradients or drawings. The browser's stock effect items do not follow it yet: each is a
gradient card with an outline and a shadow, has no icon, and shows its category and parameter
count instead of a description.

## Non-goals

- Foundational surface, typography, and signal tokens — owned by the design system.
- Layout primitives — owned by the layout-components spec.
- Plugin icon glyph design.

## Requirements

These criteria are targets, and this spec is still in progress. A criterion can be unmet even where
it does not say so; known gaps are named where they matter.

### AC-001 — Each premium device defines a namespaced accent token

Every premium device must declare its primary accent color as a namespaced CSS variable
(e.g. `--plugin-grinder-accent`).

No device declares such a variable yet. The browser items in
`src/modules/ContentBrowser/presentations/components/Sidebar/InstrumentCard.tsx` use the shared
`--color-accent-*` variables from `src/styles/tokens.css`, except Grand Boule, which uses Tailwind's
neutral greys; their icon glows, and tints in the device faceplates in `src/styles/main.css`, are
literal colours.

Verify with: `manual` — grep `src/styles/main.css` for each premium device's namespaced accent variable

### AC-002 — Premium accents are unique and keep their distance

Every premium accent must be unique, and any two must be at least 0.045 apart in OKLab in
both themes. Identity must never rest on hue alone: each device's drawing must differ too. These
pairs do not yet meet the limit: Gluten and Crumbs, which share lavender, in both themes; and
Toaster and Crust in the light theme. These distances were measured on the accents in
`src/modules/ContentBrowser/presentations/components/Sidebar/InstrumentCard.tsx`; other places
in the code use a different accent for some devices.

Verify with: `manual` — compute the OKLab distance of every pair of premium accents in both themes

### AC-003 — Active-state colors meet AA contrast

Every active-state color must meet WCAG 2.1 AA (4.5:1) contrast against the plugin's
own panel background.

Verify with: `manual` — measure each active color's contrast ratio on `#111111` and `#050505`

### AC-004 — Each premium device exposes the standard surface utilities

`src/styles/main.css` must define `{device}-faceplate` and `{device}-window` utilities for
every premium device, and `{device}-tab-active` where its editor has tabs.

Verify with: `manual` — confirm `src/styles/main.css` defines them for each premium device

### AC-005 — Premium browser items carry the device's identity

Each premium device's browser item must show the device's own drawing in its accent, with no
accent bar and no faceplate-themed icon container.

Not built yet: no premium device has its own drawing in the browser. Each item shows a library
icon in an accent-tinted box with a glow.

Verify with: `manual` — open the browser and confirm each premium item shows its drawing in its accent

### AC-006 — Adding a premium device follows the identity checklist

A new premium device must have its own drawing and pass the accent uniqueness and distance
rule (AC-002), AA contrast (AC-003), and the required utilities (AC-004) before merge.

Verify with: `manual` — run the checklist against the candidate device

### AC-007 — Known near-collisions stay resolved to distinct colors

The previously-identified near-collision pairs must each render a visibly distinct
primary color: Fermenter must not reuse Bacteria's mint, Dutch Oven and Crust must
not share an identical copper, Yeast must not match Levain's coral, and Scoring must
not sit on Proof's cyan.

Verify with: `manual` — confirm Fermenter is sage (not mint), Dutch Oven is amber and Crust is peach (not the same copper), Yeast is rose (not Levain's coral), and Scoring is indigo (not Proof's cyan); the resolved assignments are recorded in `.agents/specs/plugin-identity/research.md#color-separation-analysis-recovered`

## Open questions

- [ ] (non-blocking) Should the no-collision check become an explicit local gate, or remain a
      reviewer checklist item? A checklist item satisfies the requirement today.

## Affected areas

- `src/styles/main.css` (per-device faceplate, window, and tab utilities)
- `src/styles/tokens.css` (accent tokens)
- `src/modules/ContentBrowser/presentations/components/Sidebar/InstrumentCard.tsx` (the premium
  browser items' accents and icons)

## Dropped from sources

- Re-embedding the full per-plugin hex palette and CSS module templates — those live
  with the implementation and the design system; the spec states the rules, not the
  values. The recovered per-plugin Plugin Color Matrix (13 plugins × primary/secondary
  hex + rationale) and the named-accent design-token reference are preserved in
  `.agents/specs/plugin-identity/research.md#plugin-color-matrix-recovered`.
- The measured Quick Reference Contrast Ratios table (11 colors on `#111111` and
  `#050505`, all passing) — evidence for AC-003, not a separate requirement; preserved
  in `.agents/specs/plugin-identity/research.md#quick-reference-contrast-ratios-recovered`.
- The energy-level glow-opacity tuning table — an implementation nicety, not a
  verifiable requirement; preserved in
  `.agents/specs/plugin-identity/research.md#glow-intensity--energy-level-table-recovered`.
