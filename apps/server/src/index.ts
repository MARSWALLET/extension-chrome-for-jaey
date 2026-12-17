import { existsSync } from "node:fs";
import { resolve } from "node:path";
import dotenv from "dotenv";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { loadConfig } from "./config.js";
import { createDb } from "./db/index.js";
import { buildApp } from "./app.js";

// Load .env from workspace root or current package directory if present
for (const candidate of [resolve(process.cwd(), ".env"), resolve(process.cwd(), "../../.env")]) {
  if (existsSync(candidate)) {
    dotenv.config({ path: candidate });
    break;
  }
}

async function main() {
  const config = loadConfig();
  const { db, client } = createDb(config.DATABASE_URL);
  await migrate(db, { migrationsFolder: resolve(process.cwd(), "drizzle") });
  const app = await buildApp({ config, db });

  const shutdown = async () => {
    await app.close();
    await client.end({ timeout: 5 });
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await app.listen({ port: config.PORT, host: config.HOST });
}

main().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
