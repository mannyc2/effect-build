import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { Effect } from "effect";
import * as Build from "effect-build-alchemy";

export default Alchemy.Stack(
  "effect-build-example",
  {
    providers: Build.providers(),
    state: Alchemy.localState(),
  },
  Effect.gen(function*() {
    const binary = yield* Build.BunBinary("cli-linux-x64", {
      entrypoints: ["src/cli.ts"],
      target: "bun-linux-x64",
      outfile: "dist/cli-linux-x64",
      minify: true,
    });
    const sbom = yield* Build.SbomDocument("cli-sbom", {
      source: Output.interpolate`file:${binary.path}`,
      format: "spdx-json@2.3",
      outfile: "dist/cli-linux-x64.spdx.json",
    });
    return { binary, sbom };
  }),
);
