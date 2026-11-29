import { databaseUrl } from "../src/server/db.js";

// Exit 0 when a database URL is configured (DATABASE_URL, DATABASE_POSTGRES_URL or POSTGRES_URL, as the app resolves
// it), else print one loud line and exit 1. The Vercel build (vercel.json) runs the migrations and the pg_cron schedule
// only behind it: without a database the app runs on the in-memory store and the build goes on.
if (!databaseUrl()) {
  console.log("[migrate] !!! NO DATABASE URL (DATABASE_URL / DATABASE_POSTGRES_URL / POSTGRES_URL): migrations skipped, the app runs on the in-memory store !!!");
  process.exit(1);
}
