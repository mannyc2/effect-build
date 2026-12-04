# Alchemy build stack example

Declares a compiled Bun binary and an SPDX 2.3 SBOM in an Alchemy v2 stack using `effect-build-alchemy`.

- `Build.providers()` registers all `effect-build-alchemy` resource providers lazily — unused toolchains are never resolved.
- `Build.BunBinary` compiles `src/cli.ts` atomically with content-hash memoization (`alchemy/Command/Memo`) and bounded streaming SHA-256 digests.
- `Build.SbomDocument` consumes `binary.path` via `Output.interpolate` so rebuilding the executable invalidates and regenerates the SBOM.

Normal verification typechecks and lints [alchemy.run.ts](alchemy.run.ts). To deploy locally with `bun` and `syft` on `PATH`:

```bash
bunx alchemy deploy
```
