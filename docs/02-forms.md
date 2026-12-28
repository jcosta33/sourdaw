# Forms

Forms use local component state (`useState`) and the shared controls and layout
primitives (`Input`, `Button`, `Row`, `Stack`). Validate in the submit handler,
render errors in the form, and delegate business logic to a use case rather than
keeping it in the component.

- Use a real `<form>` element (for example `Row as="form"`) with a submit button
  and an `onSubmit` handler; the browser supplies the keyboard and submit
  behaviour.
- Give each field an accessible label (the `htmlFor`/`id` pair or an
  `aria-label`) and connect errors with `aria-describedby` and `aria-invalid`,
  as described in the [accessibility guide](./05-accessibility.md).
- Derive values during render rather than in `useEffect`; for fetching, use
  TanStack Query, as the [state management guide](./03-state-management.md)
  describes.

A current example of a labelled form with local state, a submit button, and error
handling is `src/modules/Yeast/presentations/views/GrooveTemplateLifecycleControls.tsx`.

## Target stack (not adopted)

React Hook Form, Zod and a `Common/Form` component set are a target design, not
current practice. No application source imports them: `react-hook-form` and
`@hookform/resolvers` are not dependencies of this project, `zod` appears only
transitively through build and lint tooling, and no `Common/Form` components exist
in this repository. Do not build against that stack or treat `useState` form state
as an anti-pattern until it is adopted.
