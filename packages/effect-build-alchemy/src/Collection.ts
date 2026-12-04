import * as Declared from "alchemy/Declared";
import * as Provider from "alchemy/Provider";

/** Alchemy provider collection tag for all `effect-build-alchemy` resources. */
export class Providers extends Provider.ProviderCollection<Providers>()("EffectBuild") {}

/** Helper allowing nested `effect-build-alchemy` resource declarations inside props without an intermediate `yield*`. */
export const declarable = Declared.declarable<Providers>();
