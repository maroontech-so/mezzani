import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { query, closePool } from "./index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export async function seedInstitutions() {
  const institutions = JSON.parse(await fs.readFile(path.join(__dirname, "../config/institutions.json"), "utf8"));
  for (const item of institutions) {
    await query(
      "INSERT INTO institutions(code,name,category,domains,aliases,registration_patterns,verification_validity_months) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(code) DO UPDATE SET name=EXCLUDED.name,category=EXCLUDED.category,domains=EXCLUDED.domains,aliases=EXCLUDED.aliases,registration_patterns=EXCLUDED.registration_patterns,verification_validity_months=EXCLUDED.verification_validity_months,active=TRUE,updated_at=NOW()",
      [item.code, item.name, item.category, item.domains, item.aliases, item.registrationPatterns, item.verificationValidityMonths || 6]
    );
  }
  console.log("Seeded " + institutions.length + " institutions.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  seedInstitutions().catch((error) => {
    console.error("Database seed failed:", error);
    process.exitCode = 1;
  }).finally(() => closePool());
}
