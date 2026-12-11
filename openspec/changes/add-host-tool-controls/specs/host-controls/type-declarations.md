## ADDED Requirements

### Requirement: Shipped type declarations

The package SHALL ship TypeScript declaration files for every export path and SHALL point each export's `types` condition at them, so a consumer resolves the plugin's types from declarations instead of type-checking its `.ts` sources under the consumer's own compiler options. The shipped declarations SHALL match a fresh build of the sources.

#### Scenario: Strict consumer

- **WHEN** a project with `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noUnusedLocals`, `noUnusedParameters`, `noImplicitOverride`, `verbatimModuleSyntax` and `moduleResolution: "Bundler"` imports every export path
- **THEN** it type-checks with no errors, with `skipLibCheck` on, and the declarations report no errors of their own with it off

#### Scenario: Stale declarations

- **WHEN** a source change alters a public type and the declarations aren't rebuilt
- **THEN** the offline suite fails and names the stale file
