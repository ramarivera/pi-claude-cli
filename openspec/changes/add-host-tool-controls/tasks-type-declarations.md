# Tasks: shipped type declarations

- [x] `tsconfig.types.json` and `npm run build:types` emit declarations for `index.ts`, `entrypoints/` and `src/` into `types/`; `types/` is committed and listed in `files`.
- [x] Every export has a `types` condition pointing at its declaration, plus a top-level `types`.
- [x] Tests: the committed declarations match a fresh build; a strict consumer compiles against the package through its exports (120 errors from the `.ts` sources before the change); the declarations have no errors with library checks on.
