# effect-build-alchemy

First-class [Alchemy](https://alchemy.run/) v2 resources and providers backed by the pure-Effect `effect-build`
toolchain services (`BunBinary`, `BunBundle`, `DenoBinary`, `NodeSeaBinary`, `PythonDistributions`, `NfpmPackage`,
`SbomDocument`, `MacOSSigned`, and `WindowsSigned`).

Pass `providers()` to your Alchemy stack and declare build artifacts with lazy native-tool resolution, content-hash
memoization (`alchemy/Command/Memo`), `Artifacts.cached` per-run deduplication, machine-portable `initialCwd`-relative
paths, streaming SHA-256 digests, and redacted live output notes forwarded to Alchemy's plan/apply session.

`MacOSSigned` and `WindowsSigned` accept an optional `outfile` to copy, sign, verify, and atomically commit via
`Atomic.file` without mutating an upstream build resource's unsigned binary; omitting `outfile` signs in place and
leaves externally owned files untouched on `destroy`.
