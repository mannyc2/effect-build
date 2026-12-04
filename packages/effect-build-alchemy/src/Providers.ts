import * as Provider from "alchemy/Provider";
import { Layer } from "effect";
import type * as BunModule from "effect-build-bun/Bun";
import type * as DenoModule from "effect-build-deno/Deno";
import type * as NfpmModule from "effect-build-nfpm/Nfpm";
import type * as NodeSeaModule from "effect-build-node-sea/NodeSea";
import type * as PythonModule from "effect-build-python/Python";
import type * as SbomModule from "effect-build-sbom/Sbom";
import type * as SignToolModule from "effect-build-windows/SignTool";
import { MacOSSigned, MacOSSignedProvider } from "./Apple.js";
import type { AppleProviderOptions } from "./Apple.js";
import { BunBinary, BunBinaryProvider, BunBundle, BunBundleProvider } from "./Bun.js";
import { declarable, Providers } from "./Collection.js";
import { DenoBinary, DenoBinaryProvider } from "./Deno.js";
import { NfpmPackage, NfpmPackageProvider } from "./Nfpm.js";
import { NodeSeaBinary, NodeSeaBinaryProvider } from "./NodeSea.js";
import { PythonDistributions, PythonDistributionsProvider } from "./Python.js";
import { SbomDocument, SbomDocumentProvider } from "./Sbom.js";
import { WindowsSigned, WindowsSignedProvider } from "./Windows.js";

export { declarable, Providers };

export interface ProvidersOptions {
  readonly bun?: BunModule.Options | undefined;
  readonly deno?: DenoModule.Options | undefined;
  readonly nodeSea?: NodeSeaModule.Options | undefined;
  readonly python?: PythonModule.Options | undefined;
  readonly nfpm?: NfpmModule.Options | undefined;
  readonly sbom?: SbomModule.Options | undefined;
  readonly apple?: AppleProviderOptions | undefined;
  readonly windows?: SignToolModule.Options | undefined;
}

/**
 * Registers all `effect-build-alchemy` resource providers in one `ProviderCollection` layer compatible with
 * Alchemy's `StackProps.providers`. Native tools are resolved lazily on first use so stacks only require the
 * toolchains they actually reconcile.
 */
export const providers = (options?: ProvidersOptions) =>
  Layer.effect(
    Providers,
    Provider.collection([
      BunBinary,
      BunBundle,
      DenoBinary,
      NodeSeaBinary,
      PythonDistributions,
      NfpmPackage,
      SbomDocument,
      MacOSSigned,
      WindowsSigned,
    ]),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        BunBinaryProvider(options?.bun),
        BunBundleProvider(options?.bun),
        DenoBinaryProvider(options?.deno),
        NodeSeaBinaryProvider(options?.nodeSea),
        PythonDistributionsProvider(options?.python),
        NfpmPackageProvider(options?.nfpm),
        SbomDocumentProvider(options?.sbom),
        MacOSSignedProvider(options?.apple),
        WindowsSignedProvider(options?.windows),
      ),
    ),
  );
