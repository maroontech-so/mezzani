import "dotenv/config";
import { runKycCleanup } from "../src/services/cleanup.js";
import { closePool } from "../src/db/index.js";

runKycCleanup().catch((error) => {
  console.error("Meza cleanup failed:", error);
  process.exitCode = 1;
}).finally(() => closePool());
