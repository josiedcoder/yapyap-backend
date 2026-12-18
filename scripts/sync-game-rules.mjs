// Copies game rules from the app into src/games, so online matches run exactly the same
// rules and physics as the phone. Run after changing any of these files in the app:
//   node scripts/sync-game-rules.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const from = join(here, "../../mobile/src/lib/games");
const to = join(here, "../src/games");
const FILES = ["basketball.ts", "bowling.ts", "golf.ts", "pool.ts", "snakes.ts", "checkers.ts", "chess-ai.ts", "chess-match.ts", "penalty.ts"];

for (const f of FILES) {
  let src;
  try {
    src = readFileSync(join(from, f), "utf8");
  } catch {
    continue;
  }
  const body = src
    .replace(/from '@\/lib\/games\/([\w-]+)'/g, 'from "./$1.js"')
    // The computer's levels are a plain type in the app's bot list.
    .replace(/import type \{ Difficulty \} from '@\/data\/bots';/, 'type Difficulty = "Easy" | "Medium" | "Hard";');
  const head = `// @ts-nocheck -- type-checked in the app, whose settings allow plain array lookups; kept identical to it.\n// Copied from the app (mobile/src/lib/games/${f}) by scripts/sync-game-rules.mjs: don't edit here.\n`;
  writeFileSync(join(to, f), head + body);
  console.log("copied", f);
}
