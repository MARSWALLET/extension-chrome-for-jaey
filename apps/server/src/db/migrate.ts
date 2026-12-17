import { existsSync } from "node:fs";
import { resolve } from "node:path";
import dotenv from "dotenv";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createDb } from "./index.js";

for (const candidate of [resolve(process.cwd(), ".env"), resolve(process.cwd(), "../../.env")]) {
  if (existsSync(candidate)) {
    dotenv.config({ path: candidate });
    break;
  }
}

async function main() {
  const databaseUrl =
    process.env.DATABASE_URL ?? "postgresql://agent:agent_dev_password@localhost:5432/browser_agent";
  const { db, client } = createDb(databaseUrl);
  try {
    await migrate(db, { migrationsFolder: resolve(process.cwd(), "drizzle") });
    console.log("Database migrations applied successfully.");
  } finally {
    await client.end({ timeout: 5 });
  }
}

main().catch((err) => {
  console.error("Migration failed:", err);
  process.exit(1);
});
