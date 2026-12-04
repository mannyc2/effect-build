import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Option, Path, Sink } from "effect";
import { Git } from "effect-build-git";
import * as Tool from "effect-build/Tool";
import { ChildProcess } from "effect/process";

const native = Git.layer({ executable: process.env.EFFECT_BUILD_GIT }).pipe(Layer.provideMerge(NodeServices.layer));

it.live(
  "real Git commits, tags, pushes to a local bare remote, inspects, clones, and fetches",
  () =>
    Layer.build(native).pipe(Effect.flatMap((context) =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "effect-build-git-" });
        const remote = path.join(root, "remote.git");
        const work = path.join(root, "work");
        const clone = path.join(root, "clone");
        const gitTool = yield* Tool.make("git", { executable: process.env.EFFECT_BUILD_GIT });
        yield* gitTool.run(
          ChildProcess.make(gitTool.executable, ["init", "--bare", remote], { stdin: "ignore" }),
          Sink.drain,
        );
        yield* gitTool.run(
          ChildProcess.make(gitTool.executable, ["init", "-b", "main", work], { stdin: "ignore" }),
          Sink.drain,
        );
        yield* gitTool.run(
          ChildProcess.make(gitTool.executable, ["remote", "add", "origin", remote], { cwd: work, stdin: "ignore" }),
          Sink.drain,
        );
        yield* fs.writeFileString(path.join(work, "hello.txt"), "hello git\n");

        const git = yield* Git;
        const sha = yield* git.commit({
          directory: work,
          paths: ["hello.txt"],
          message: "initial commit",
          authorName: "Test User",
          authorEmail: "test@example.com",
        });
        yield* git.tag({
          directory: work,
          name: "v0.1.0",
          message: "v0.1.0",
          authorName: "Test User",
          authorEmail: "test@example.com",
        });
        yield* git.push({ directory: work, remote: "origin", refspecs: ["main", "v0.1.0"] });

        const info = yield* git.inspect({ directory: work });
        assert.strictEqual(info.commit, sha);
        assert.deepStrictEqual(info.branch, Option.some("main"));
        assert.deepStrictEqual(info.tags, ["v0.1.0"]);
        assert.isFalse(info.dirty);
        assert.deepStrictEqual(info.remoteUrl, Option.some(remote));

        const clonedDir = yield* git.clone({ url: remote, directory: clone, branch: "main" });
        assert.strictEqual(clonedDir, clone);
        yield* git.fetch({ directory: clone, remote: "origin", tags: true });
        const clonedInfo = yield* git.inspect({ directory: clone });
        assert.strictEqual(clonedInfo.commit, sha);
        assert.deepStrictEqual(clonedInfo.tags, ["v0.1.0"]);
      }).pipe(Effect.provideContext(context))
    )),
  60_000,
);
