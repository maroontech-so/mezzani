import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { query, closePool, withTransaction } from "../src/db/index.js";

async function runCleanup() {
  const root = process.env.KYC_STORAGE_DIR || path.resolve(".private/kyc");
  const expired = await query(
    "SELECT d.request_id,d.storage_key FROM verification_documents d JOIN verification_requests r ON r.id=d.request_id WHERE d.purge_after<NOW() AND r.status='pending_manual_review'"
  );
  for (const item of expired.rows) {
    await fs.unlink(path.join(root, item.storage_key)).catch(() => {});
    await withTransaction(async (client) => {
      await client.query("UPDATE verification_requests SET status='expired',updated_at=NOW() WHERE id=$1 AND status='pending_manual_review'", [item.request_id]);
      await client.query("UPDATE users SET verification_status='expired',updated_at=NOW() WHERE id=(SELECT user_id FROM verification_requests WHERE id=$1)", [item.request_id]);
      await client.query("DELETE FROM verification_documents WHERE request_id=$1", [item.request_id]);
    });
  }
  const otp = await query("DELETE FROM email_otp_challenges WHERE expires_at<NOW()-INTERVAL '1 day' OR consumed_at<NOW()-INTERVAL '1 day'");
  console.log(JSON.stringify({ expiredDocuments: expired.rowCount, purgedOtpRows: otp.rowCount, ranAt: new Date().toISOString() }));
}

runCleanup().catch((error) => {
  console.error("Meza cleanup failed:", error);
  process.exitCode = 1;
}).finally(() => closePool());
