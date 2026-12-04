import { Console, Effect } from "effect";

export const main = Console.log("hello from effect-build-alchemy");

void Effect.runPromise(main);
