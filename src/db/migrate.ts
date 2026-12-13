import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { db, pool } from "./client.js";

const migrationsFolder = fileURLToPath(new URL("../../drizzle", import.meta.url));

/** Applies any migrations in drizzle/ that haven't run yet. Safe to run repeatedly. */
export async function runMigrations() {
  await migrate(db, { migrationsFolder });
}

// Run directly: npm run db:migrate
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await runMigrations();
    console.log("Migrations are up to date.");
  } finally {
    await pool.end();
  }
}
