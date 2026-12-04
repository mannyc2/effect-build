import { assert, it } from "@effect/vitest";
import { Config, Effect, FileSystem, Layer, Option, Path, Redacted } from "effect";
import { Git } from "effect-build-git";
import { ToolTest } from "effect-build/testing";
import * as Tool from "effect-build/Tool";
import { ChildProcessSpawner } from "effect/process";
import type { CommandLine } from "effect/process";

const sha = "a".repeat(40);

it.effect("Git.inspect reads root, commit, branch, tags, dirty state, and remote URL", () =>
  Effect.gen(function*() {
    const calls: Array<ReadonlyArray<CommandLine.Word>> = [];
    const spawner = ToolTest.layer((command) =>
      Effect.sync(() => {
        if (command._tag !== "StandardCommand") return assert.fail("expected StandardCommand");
        calls.push(command.args);
        const key = Tool.display(command.args);
        switch (key) {
          case "rev-parse --show-toplevel":
            return ToolTest.handle({ stdout: "/repo\n" });
          case "rev-parse --verify HEAD":
            return ToolTest.handle({ stdout: `${sha}\n` });
          case "symbolic-ref --quiet --short HEAD":
            return ToolTest.handle({ stdout: "main\n" });
          case "tag --points-at HEAD":
            return ToolTest.handle({ stdout: "v1.0.0\nv1.0.0-rc.1\n" });
          case "status --porcelain":
            return ToolTest.handle({ stdout: " M README.md\n" });
          case "remote":
            return ToolTest.handle({ stdout: "origin\nupstream\n" });
          case "remote get-url upstream":
            return ToolTest.handle({ stdout: "https://example.com/org/repo.git\n" });
          default:
            return assert.fail(`unexpected git args: ${key}`);
        }
      })
    );
    const git = yield* Git.make({ executable: "git" }).pipe(
      Effect.provideContext(yield* Layer.build(Layer.mergeAll(spawner, FileSystem.layerNoop({}), Path.layer))),
    );
    const info = yield* git.inspect({ directory: "/repo/subdir", remote: "upstream" });
    assert.strictEqual(info.root, "/repo");
    assert.strictEqual(info.commit, sha);
    assert.deepStrictEqual(info.branch, Option.some("main"));
    assert.deepStrictEqual(info.tags, ["v1.0.0", "v1.0.0-rc.1"]);
    assert.isTrue(info.dirty);
    assert.deepStrictEqual(info.remoteUrl, Option.some("https://example.com/org/repo.git"));
    assert.strictEqual(calls.length, 7);
  }));

it.effect("Git.inspect handles detached HEAD, clean tree, and missing remote", () =>
  Effect.gen(function*() {
    const spawner = ToolTest.layer((command) =>
      Effect.sync(() => {
        if (command._tag !== "StandardCommand") return assert.fail("expected StandardCommand");
        const key = Tool.display(command.args);
        switch (key) {
          case "rev-parse --show-toplevel":
            return ToolTest.handle({ stdout: "/repo\n" });
          case "rev-parse --verify HEAD":
            return ToolTest.handle({ stdout: `${sha}\n` });
          case "symbolic-ref --quiet --short HEAD":
            return ToolTest.handle({ exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)) });
          case "tag --points-at HEAD":
          case "status --porcelain":
          case "remote":
            return ToolTest.handle({ stdout: "" });
          default:
            return assert.fail(`unexpected git args: ${key}`);
        }
      })
    );
    const git = yield* Git.make({ executable: "git" }).pipe(
      Effect.provideContext(yield* Layer.build(Layer.mergeAll(spawner, FileSystem.layerNoop({}), Path.layer))),
    );
    const info = yield* git.inspect({ directory: "/repo" });
    assert.deepStrictEqual(info.branch, Option.none());
    assert.deepStrictEqual(info.tags, []);
    assert.isFalse(info.dirty);
    assert.deepStrictEqual(info.remoteUrl, Option.none());
  }));

it.effect("Git clone, fetch, commit, tag, and push render native flags and keep redacted URLs scrubbed", () =>
  Effect.gen(function*() {
    const path = yield* Path.Path.pipe(Effect.provideContext(yield* Layer.build(Path.layer)));
    const calls: Array<ReadonlyArray<CommandLine.Word>> = [];
    const secretUrl = Redacted.make("https://x-access-token:ghs_secret@github.com/org/repo.git");
    const spawner = ToolTest.layer((command) =>
      Effect.sync(() => {
        if (command._tag !== "StandardCommand") return assert.fail("expected StandardCommand");
        calls.push(command.args);
        if (command.args[0] === "rev-parse") return ToolTest.handle({ stdout: `${sha}\n` });
        if (command.args[0] === "clone" && command.args.includes("--bare")) {
          return ToolTest.handle({
            stderr: "fatal: repository 'https://x-access-token:ghs_secret@github.com/org/repo.git' not found",
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(128)),
          });
        }
        return ToolTest.handle();
      })
    );
    const context = yield* Layer.build(
      Git.layerConfig({ executable: Config.succeed("git") }).pipe(
        Layer.provide([spawner, FileSystem.layerNoop({}), Path.layer]),
      ),
    );
    const git = yield* Git.pipe(Effect.provideContext(context));
    const cloned = yield* git.clone({ url: secretUrl, directory: "checkout", branch: "main", depth: 1 });
    assert.strictEqual(cloned, path.resolve("checkout"));
    yield* git.fetch({ directory: "checkout", remote: "origin", tags: true, prune: true });
    const commit = yield* git.commit({
      directory: "checkout",
      paths: ["Formula/app.rb"],
      message: "release 1.0.0",
      authorName: "Release Bot",
      authorEmail: "bot@example.com",
    });
    assert.strictEqual(commit, sha);
    yield* git.tag({
      directory: "checkout",
      name: "v1.0.0",
      message: "Release v1.0.0",
      authorName: "Release Bot",
      authorEmail: "bot@example.com",
    });
    yield* git.push({ directory: "checkout", remote: "origin", refspecs: ["HEAD:main"], atomic: true });

    const error = yield* Effect.flip(git.clone({ url: secretUrl, directory: "bad", bare: true }));
    assert.include(error.message, "<redacted>");
    assert.notInclude(JSON.stringify(error), "ghs_secret");

    assert.deepStrictEqual(calls.slice(0, 7), [
      ["clone", "--branch", "main", "--depth", "1", "--", secretUrl, path.resolve("checkout")],
      ["fetch", "--tags", "--prune", "origin"],
      ["add", "--", "Formula/app.rb"],
      ["-c", "user.name=Release Bot", "-c", "user.email=bot@example.com", "commit", "-m", "release 1.0.0"],
      ["rev-parse", "--verify", "HEAD"],
      [
        "-c",
        "user.name=Release Bot",
        "-c",
        "user.email=bot@example.com",
        "tag",
        "-a",
        "-m",
        "Release v1.0.0",
        "v1.0.0",
      ],
      ["push", "--atomic", "origin", "HEAD:main"],
    ]);
  }));
