# Changelog

## 0.10.0

Effect **4.2.0** alignment, new `git` and `npm` bindings, expanded packaging/publishing helpers,
and a first-class **Alchemy v2** provider package (`effect-build-alchemy`). All twelve packages
move together to `0.10.0` with `"effect": "~4.2.0"`.

- **Core (`effect-build`):**
  - `Tool`: added `TimedOut` reason (`ToolErrorReason` now has 6 reasons), `Tool.Defaults`
    (`Context.Reference` for `stderrTailBytes`, `killGracePeriod`, `defaultTimeout`), `CallHooks`
    (`timeout`, redacted `onStdoutLine`, redacted `onStderrLine`) enforced in both `run` and
    `stream`, automatic extraction of native `Redacted` args & env vars from `ChildProcess.Command`,
    `Tool.display` (over `CommandLine.display`), `ByteSize.Input` limits on `text`/`lines`,
    `effect/SemVer` + `effect/SemVerRange` version probing (exposing `tool.version`), and
    `ErrorReporter` + `Redactable` metadata on errors.
  - `Atomic`: added `Atomic.exclusiveDirectory` with exclusive reservation, sibling staging,
    emptiness + reservation identity checks, `Occupied` vs `Io` reasons, and interruption cleanup.
  - `Digest`: added branded `Sha256Hex`, `Sha512Hex`, and `SriIntegrity` schemas; streaming
    `Digest.file(path, algorithm)`, `sha512`, `sriSha512`, `verifySha512`, and `verifySriSha512`.
  - `Executable`, `Environment`, `Layout`: adopted `Bytes.Equivalence`, native `Redacted` env
    values in `Environment.scrub`, branded `PortablePath` schema, and `ErrorReporter` metadata.
- **Bindings:**
  - All existing bindings forward `Tool.CallHooks`, preserve `Redacted` args & env natively in
    `ChildProcess.make`, and use `SemVerRange` probes where applicable (`Bun`, `NodeSea`).
  - Added `Bun.pack` (`effect-build-bun`) returning schema-backed `PackedArchive` with streaming
    SHA-512 SRI integrity.
  - Added `Python.publish` (`effect-build-python`) wrapping `uv publish` with trusted publishing
    and redacted token/password handling.
  - New pure-Effect packages: **`effect-build-git`** (`Git` service: `inspect`, `clone`, `fetch`,
    `commit`, `push`, `tag`) and **`effect-build-npm`** (`Npm` service: `pack`, `viewIntegrity`,
    `publish`).
- **Alchemy v2 integration (`effect-build-alchemy`):**
  - First-class Alchemy v2 provider package (`alchemy` peer dependency `^2.0.0-beta.88`, zero
    Alchemy dependency in core or any pure binding).
  - Exports `Providers`, `providers(options?)`, `declarable`, `EffectBuildError` (with Alchemy
    `UserFacingError` + Effect `ErrorReporter`), and nine lazy-resolving resources: `BunBinary`,
    `BunBundle`, `DenoBinary`, `NodeSeaBinary`, `PythonDistributions`, `NfpmPackage`,
    `SbomDocument`, `MacOSSigned`, and `WindowsSigned` (with optional `outfile` for non-mutating
    composition via `Atomic.file`).
  - Added the typechecked [Alchemy build example](examples/alchemy-build/alchemy.run.ts).

## 0.9.0

Breaking release: native tools are ordinary Effect `Context.Service` bindings. Construct a
binding with its `make`, `layer`, or `layerConfig`, obtain it with `yield* Service`, and call
its traced methods. Operations return paths or native decoded reports. The nine packages
(core plus eight bindings) move together to stable Effect 4.0.0.

Core now exports only `Tool`, `Atomic`, `Executable`, `Digest`, `Environment`, and `Layout`.
`Tool.make` resolves once and captures the platform spawner; `run`, `stream`, and scoped
`session` use Effect's native commands and handles. Optional version probes warn once on
untested versions, failure, or timeout. They do not gate construction or operation.
`ToolError` has five real error reasons: `NotFound`, `Process`, `Exit`, `Output`, and `Limit`.
Process errors replace argv and environment tokens while keeping the executable path readable.
Decoding errors carry a `detail` with schema paths and expectations, without output values or
output-derived keys. Failed exits retain only a bounded stderr tail with exact-value redaction
before trimming. `Tool.make` accepts `mapCommand`, applied to every command it runs; each binding
forwards it, for native options or `Environment.scrub`. Binding `env` values may be `Redacted`,
revealed with `Environment.reveal` and removed from the stderr tail. Windows PATH lookup selects
only `.exe` files.

File publication is explicit: producing bindings write directly by default, with
`atomic: true` opting into same-parent staging. `Atomic.context` captures the filesystem
services a binding provides to publication; checks receive the staged path and destination. Files commit with one rename; directories
commit each staged leaf and retain unrelated destination files. `Digest` streams SHA-256
and fresh verification, `Environment.scrub` replaces command environments, and `Layout`
validates portable relative leaf paths. Memoization uses Effect's own caching operations.

Bun exposes `build` and `compile`; Deno exposes native `compile` and `bundle`; uv, nFPM,
and Syft return paths or native reports. Apple exports `Codesign`, `Notarytool`, and `Stapler`;
Windows exports `SignTool`. Node SEA uses native `node --build-sea` to assemble already-bundled
source, with no postject dependency. ffprobe/ffmpeg bindings and a live encoder remain typed examples.

The hard cut deletes artifact/producer records, core targets, `Tool.provider`, compatibility
aliases, the old error set and testing framework, and the persistent cache API. The esbuild,
Rolldown, and archives packages, Python wheel writer, and Bun/Deno JavaScript API subpaths
are removed. Applications own JavaScript bundler integration, file-format writers, and
release composition.

`effect-build/testing` now exports `ToolTest.handle` and `ToolTest.layer` over the native
spawner seam. Application tests replace services with `Layer.succeed`. Typechecked workspace
examples and TypeDoc over actual exports/JSDoc replace the old artifact-oriented guides.
See [getting started](docs/getting-started.md) for the source API.

## 0.8.0

Every binary provider now uses `Tool.provider(Service, spec)`, with declared tested versions,
constraints and host requirements. `Tool.versionPattern` extracts probe versions and
`Tool.check` reports operation-specific version failures. The provider table is generated.
Operations accept explicit environments and opt-in scrubbing without changing inherited defaults.

`effect-build/testing` exports the scripted spawner, real-file fixtures, fault injection,
path layers and a runner-independent provider conformance suite. `Cache.cached` stores declared
input keys in Effect `KeyValueStore`, streams whole-file objects, and restores verified files
or directory manifests through `Commit.output`. Pass a schema to preserve provider refinements.

Breaking changes: `tested` is an array of exact versions; version failures use
`ToolVersionUnsupported` instead of `InputInvalid`; `Tool.producer` is now `Tool.producedBy`;
provider layer errors uniformly include `ArtifactError`; Node SEA service `builder` is now
`tool`. `Tool.run` also requires `FileSystem` and `Path` for scoped environment scrubbing;
standard platform layers already supply them. There are no aliases. Update the twelve
published packages together.

## 0.7.0

0.7.0 composes compilers and packagers through one `Artifact.File | Artifact.Executable | Artifact.Directory` record with numeric byte counts and SHA-256. Bun and Deno compile and bundle,
esbuild and now-public Rolldown retain scoped native APIs, and Node SEA consumes artifact inputs.
The same executable feeds archives, OS packages, and the new Python wheel writer without external
tools; uv builds projects and Syft generates SBOMs. Apple and Windows signing remain experimental.
This release deletes `Author/*`, parallel hashed/unhashed identities, generated contracts, launch
reauthentication, command wrappers for esbuild/Rolldown, and unused utility wrappers; checks and
staging are combinators and options.

Every error prints as `Tag: message`, and tool errors name their tool in `tool` rather than
shadowing `Error.name`. Tool providers export `supported` (the range their layer accepts by
default) and `tested` (the exact versions real-tool CI runs). `Tool.locate` finds an executable
without probing it, `Tool.resolve` hashes every tool incrementally, and `Commit.output` is the
provider default that honors `atomic`, `onExists`, and `prefix` (`Commit.ProducerOptions`)
through every producer. Sibling-staged directory roots commit at 0755, direct directory output
starts from an empty destination, and Node SEA reads its target from the base executable's
header. Optional inputs accept `undefined`, so
`Bun.layer({ executable: process.env.EFFECT_BUILD_BUN })` needs no branch.

Archives, wheels, verified copies and Git source tars stream their inputs in 64 KiB
chunks through `Artifact.streamVerified` and `Artifact.copyVerified`; nothing buffers a
whole file except `Artifact.readVerified`. The 512 MiB input cap and the `limits` exports
are gone. ZIP32 and ustar field widths are the only size limits, reported as
`Archive.FormatLimit` before any output is staged, and tar.gz no longer inherits ZIP's entry
count. One streaming ZIP encoder, `Archive.Zip.encode`, writes both archives and wheels:
`effect-build-python` depends on `effect-build-archives`, and `Python.wheel` fails with
`Archive.FormatLimit` or `Archive.EntrySizeMismatch` instead of its own `InputInvalid`. ZIP
entries carry data descriptors.

Effect peer ranges accept `>=4.0.0-rc.108 <4.1.0-0`, the shape Effect's platform packages use;
4.0.0-rc.108 stays the tested version and a non-gating CI consumer observes the `rc` dist-tag.
`bun-types` is an optional peer of `effect-build-bun/api` rather than a dependency, so Node
consumers install no Bun declarations. esbuild is a peer of `effect-build-esbuild`
(`>=0.28.2 <0.29.0`, tested with 0.28.2), so one esbuild serves the consumer and the wrapper;
Rolldown stays pinned while the wrapper uses its experimental engine API.

Standalone Darwin executables sign through `Apple.sign` with the hardened runtime, a secure
timestamp, and entitlements given as a plist artifact or as keys; `Bun.entitlements` lists what
Bun-compiled binaries need. They notarize as ZIP archives and are assessed with their accepted
reference, since Apple cannot staple standalone binaries, and `Apple.pkg` puts one in an installer
that lands in `/usr/local/bin`. `Windows.sign` accepts Azure Trusted
Signing credentials. An on-demand signing workflow runs both credentialed paths on real identities.

### Upgrading from 0.6

0.7 replaces 0.6 rather than extending it: there are no compatibility aliases. Update every
effect-build package together, install `effect`, `@effect/platform-node`, and
`@effect/platform-node-shared` at one 4.0 release candidate (rc.108 is tested), and import from
ESM. [Getting started](docs/getting-started.md) has the complete first build.

| 0.6                                                          | 0.7                                                                                                                                                                                             |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bun and Deno `Command/*` and `Api/*` modules                 | Package-root `compile`, `bundle`, `watch` (Bun adds `build`, Deno adds `transpile`) with `layer({ executable?, version? })`; native APIs at `effect-build-bun/api` and `effect-build-deno/api`. |
| esbuild `Api/*` and selected-command wrappers                | Package-root `build`, `buildToDirectory`, `transform`, and scoped `context`. CLI wrappers are gone.                                                                                             |
| Private Rolldown implementation                              | Public `effect-build-rolldown` with `buildToDirectory`, scoped builders, and a watch stream.                                                                                                    |
| Hashed and unhashed identities, decimal byte strings         | `Artifact.File`, `Artifact.Executable`, `Artifact.Directory`; `bytes` is a number and `sha256` is always present.                                                                               |
| Admission, finalization, and adoption operations; `Author/*` | `Artifact.file`, `Artifact.executable`, `Artifact.directory` record real paths; `Artifact.verify` checks them later; `Artifact.encode`/`decode` carry core records as JSON.                     |
| Launch reauthentication                                      | The provider layer resolves, hashes, and probes once; later launches use the recorded path.                                                                                                     |
| Producer-owned release orchestration                         | Compose operations with `Effect.gen`, `Effect.forEach`, `Commit.atomic`, checksums, and artifact records. Publishing belongs to the caller's release system.                                    |
| nFPM metadata fields at the top level                        | `Nfpm.package({ config: { name, version, arch, ...nativeConfig }, contents, format, outfile })`.                                                                                                |
| GNU/Linux descriptors and native triples                     | Eight core targets; Linux without `-musl` means glibc. Bun and Deno still accept their native names. Windows outputs must already end in lowercase `.exe`.                                      |
| Wheel ZIP32 limits as `Python.InputInvalid`                  | `Archive.FormatLimit` and `Archive.EntrySizeMismatch` from `effect-build-archives`.                                                                                                             |

Every producer accepts `atomic`, `onExists`, and `prefix`; `Commit.atomic(..., { staging: "sibling" })`
wraps a release directory that holds bundles so relative imports and source maps keep their
depth. `Artifact.encode` intentionally drops provider refinements (Windows signatures, Deno
runtime records, Apple products and tickets); persist those with the provider's exported schema.

## 0.6.3

Fix the final registry consumer to pass Bun 1.3.14 its config path as one
`--config=<path>` argument. The split spelling was parsed as an install
dependency, so final verification stopped after all eleven 0.6.2 packages and
the immutable GitHub Release had been published. A regression now executes
the actual consumer install arguments with the pinned Bun CLI. Corrected
Node and Bun consumers and the full diagnostic collector passed against the
existing 0.6.2 publications before preparing this new source-bound release.

The readiness namespace audit and protected publisher now verify historical
placeholder bytes after public `latest` advances. Public version history must
match the authenticated readiness snapshot throughout publication; only the
reserved Rolldown package requires a singleton history. The simulated registry
and readiness evidence retain every version named by their expected tags.

Library implementations and all 42 public modules are unchanged. The 0.6.2
packages, tag, and assets remain intact; 0.6.3 receives fresh certification.
Credential-backed Apple artifact certification remains deferred.

## 0.6.2

The 0.6.1 publication stopped after `effect-build@0.6.1` because npm 11.11.0
bundles Sigstore verifier 3.1.0, whose verified signer result does not expose
certificate OIDs. The publisher now checks the required OIDs on the exact
certificate consumed by successful verification, retaining the existing
signature, trust, identity, and source checks. An offline regression test runs
the actual extracted child with the real npm-bundled verifier.

The library contents are unchanged. All eleven public packages target 0.6.2
from a newly certified release commit; the existing core-only 0.6.0 and 0.6.1
versions remain on npm and are not complete lockstep releases. Apple artifact
certification remains deferred; this release contains npm API/library bytes.

## 0.6.1

This attempt also stopped after publishing only `effect-build`; see 0.6.2.

Identical library contents to 0.6.0. The 0.6.0 lockstep publication stopped
after `effect-build@0.6.0` was published because the certified publisher had
no settle window for npm read replication and, on resume, compared the
readiness baseline instead of the live registry for already-published
packages. Both defects are fixed; the fixed publisher changes the release
point, and the plan forbids adopting a prefix whose provenance names a
different source commit, so the remaining ten packages ship together with
`effect-build` as 0.6.1. `effect-build@0.6.0` stays on npm as an orphan
version and is not part of any lockstep release.

## 0.6.0

Research-scope-complete implementation hard cut. All eleven public packages
move in lockstep; this is breaking throughout. `effect-build-rolldown` remains
private and reservation-only. Formal cross-repository launch evidence is
tracked separately and is not implied by this implementation changelog.

The v0.6.0 release publishes npm API/library bytes only, including the
`effect-build-apple` API/library package. It does not publish signed or
notarized App, DMG, or PKG products. Credential-backed Apple artifact
certification was not run and has not passed; it and the AWS Notary journal are
excluded from the v0.6.0 readiness gate. Signed/notarized macOS distribution is
deferred to a later, separately qualified release.

Release readiness authenticates the exact candidate plus exactly three hosted
proofs: exact-main CI, exact protected-body fake-registry certification, and
eleven-package npm OIDC dry-run certification. Unsupported npm administrative
inventories and GitHub Administration-only observation are not modeled as
external receipts. The dry-run proves package-specific exchange acceptance and
unchanged registry state, not upload, provenance, publication, exclusive
publisher inventory, token absence, package policy, or account 2FA state.
GitHub Release immutability is re-observed by an operator immediately before
draft creation and publication, and final verification requires the published
Release to report immutable.

- One generated `effect-build/combined-contract@1` accounts for 67 provider
  operations, 46 non-operation findings, and 19 capabilities across archives,
  Python, nFPM, Apple, Windows, and SBOM. The public API snapshot is a validated
  projection of this contract rather than a second authority.
- Core now owns the only hashed file, tree, executable, selected-tool, and
  adoption identities. File/tree/executable finalizers stage privately,
  observe, inspect, re-observe, reconstruct from held verified content, and
  commit with one uninterruptible same-parent rename. Verified continuations
  lend bytes or a private tree snapshot without promoting mutable paths.
- Provider operations move to permanent native `Api` and `Command` lanes.
  Flat `Build`, `Bundle`, `CompileExecutable`, `Context`, `Watch`, and
  `AssembleExecutable` subpaths are removed without compatibility aliases.
  Selected commands record exact executable content and reauthenticate it
  immediately before every launch; providers own admission and typed errors.
- Bun exposes admitted API/command breadth, Deno exposes admitted command
  transpilation and executable compilation, esbuild exposes admitted API and
  command breadth, and Node SEA exposes command assembly. All 19 live Rolldown
  operations remain implemented package-private; its rejected row is absent,
  its package is private, and its root is inert.
- New `effect-build-archives`: deterministic ZIP/tar.gz layouts and exact
  Git-tree source archives, with typed traversal, duplicate, case/Unicode,
  and invalid-prefix rejection.
- New `effect-build-python`: exactly one wheel and one sdist through one
  resolved uv frontend, a required `uv.lock`, forced PEP 517, no Python
  downloads, and a private scoped cache.
- New `effect-build-nfpm`: deb, rpm, apk, Arch Linux, and unsigned MSIX from
  typed metadata, verified payload artifacts, and private native nFPM
  configuration whose override/script/signing escape hatches are rejected.
- New `effect-build-windows`: SignTool MSIX signing and `/pa` verification
  with SHA-256 digests, RFC 3161 SHA-256 timestamps, PFX and certificate-store
  credential backends, and credential-scrubbed failures.
- New `effect-build-sbom`: explicit directory/file scan subjects and
  exact finalized scan subjects and schema-decoded SPDX JSON 2.3 and
  CycloneDX JSON 1.6 output from Syft.
- New `effect-build-apple`: exact arm64/x64 app, UDZO DMG, and flat-pkg
  products; Developer ID app/pkg signing; credential-free durable notary
  references with fresh-runner info/log; stapling; and Gatekeeper assessment.
- Only explicit producer finalizers return canonical durable artifacts.
  Provider-native memory results, scoped handles, notarization/assessment
  evidence, and provider-direct directories retain their honest native shape.
- `Artifact.adoptFile` and `adoptTree` provide path-free logical-name/digest
  handoffs. effect-build owns production and finalization; downstream release
  systems own plans, mutation journals, continuation, and publication.
- The packed-consumer gate installs every public tarball, imports every public
  module, runs a native in-memory provider API, finalizes immutable bytes,
  adopts them by logical name/digest, and proves later mutation is rejected.
- npm publication is no longer triggered by a green push. It requires a
  manual exact-SHA dispatch and the repository's protected npm environment
  approval.

## 0.5.0

A ground-up simplification and broadening of the 0.4 candidate. Breaking
throughout; 0.4.0 was never published.

New surface on the rebuilt kernel:

- `Artifact.Bundle` — multi-file artifacts with per-file `bytes` and
  optional `sha256`, published through the same staged pipeline
  (`Toolchain.publishBundle`, per-file renames into `outdir`).
- `effect-build-bun/Bundle` — `bun build` with `target`
  (browser/bun/node), `format`, `minify`, `sourcemap`, `splitting`,
  `packages`, and `external`.
- `effect-build-deno/Bundle` — `deno bundle` (Deno ≥ 2.4) with `platform`
  (browser/deno), `minify`, `codeSplitting`, `sourcemap`, and `external`.
- `effect-build-esbuild` gains `Build.transform`,
  `Build.analyzeMetafile`, and `Watch.changes` — watch mode as a `Stream`
  of build results whose end stops the watcher.
- New package `effect-build-rolldown`: scoped in-process bundles
  (`Build.make`/`generate`/`write` over the native `RolldownBuild`, with
  `close` owned by the Scope) and `Watch.events` streaming sanitized
  watcher events.

- One artifact type: `Artifact.Executable` with `path`, numeric `bytes`,
  `target`, `tool { name, version }`, and an optional `sha256` (hashing is
  on by default; pass `hash: false` to skip). The `observation` modes,
  `Hashed*/Unhashed*` twins, and `DecimalBytes` strings are gone.
- One error set: `ToolNotFound`, `ToolFailed`, `UnsupportedTarget`,
  `PublishFailed` (plus `EsbuildFailed` wrapping native diagnostics)
  replace the fifteen-variant admission/refusal taxonomies.
- Warn-only version policy: layers probe the tool once and log one warning
  outside the CI-tested range. `allowUntestedVersion` is gone, and the
  Ubuntu-24.04 host gate is gone — every operation now works on any host
  its tool supports.
- Flat inputs: tool options move to the top level (`minify`, `sourcemap`,
  `bytecode`, `bundle`, `permissions`); `target` defaults to the host;
  windows outputs gain a missing `.exe` suffix on the committed path.
- `compileExecutableMatrix` is removed — fan out with
  `Effect.forEach(inputs, compileExecutable, { concurrency })`.
- Core is rebuilt around a real kernel: `effect-build/Target` (one
  value-level target table), `effect-build/Toolchain` (resolve-once
  selection, scoped spawn, version probe, staged atomic publication).
  `SystemTarget.Descriptor`, `Matrix`, and the type-only `Author/*`
  contracts are removed.
- Node SEA assets are a keyed record (duplicate keys unrepresentable),
  mains may come from a file or raw bytes, and assembly targets the host
  through `node --check` + `node --build-sea`.
- Launch reauthentication, double artifact observation, native
  header parsers, the import-scanning main validator, and per-operation
  re-hashing of tools are all removed; publication keeps the staged
  atomic rename and a 4-byte native-magic sanity check.

## 0.4.0 (unpublished candidate)

Replaced the 0.3 public surface behind a freeze process; never published.
