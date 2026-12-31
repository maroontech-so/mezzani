import fs from "node:fs/promises";
import path from "node:path";
import { query, withTransaction } from "../db/index.js";

export async function runKycCleanup() {
  const storageRoot = process.env.KYC_STORAGE_DIR || path.resolve(".private/kyc");
  await fs.mkdir(storageRoot, { recursive: true, mode: 0o700 });

  const expired = await withTransaction(async (client) => {
    const rows = await client.query(
      "SELECT d.request_id,d.storage_key,d.storage_ciphertext,r.user_id FROM verification_documents d JOIN verification_requests r ON r.id=d.request_id WHERE d.purge_after<=NOW() AND r.status='pending_manual_review' FOR UPDATE OF d,r SKIP LOCKED"
    );
    const removed = [];
    for (const row of rows.rows) {
      if (!row.storage_ciphertext) {
        const fullPath = path.join(storageRoot, path.basename(row.storage_key));
        await fs.unlink(fullPath).catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
      await client.query("UPDATE verification_requests SET status='expired',updated_at=NOW() WHERE id=$1 AND status='pending_manual_review'", [row.request_id]);
      await client.query("UPDATE users SET verification_status='expired',updated_at=NOW() WHERE id=$1 AND verification_status='pending_manual_review'", [row.user_id]);
      await client.query("DELETE FROM verification_documents WHERE request_id=$1", [row.request_id]);
      removed.push(row.request_id);
    }
    return removed;
  });

  const otp = await query(
    "DELETE FROM email_otp_challenges WHERE expires_at<NOW()-INTERVAL '1 day' OR consumed_at<NOW()-INTERVAL '1 day'"
  );
  const signupOtp = await query(
    "DELETE FROM student_signup_challenges WHERE expires_at<NOW()-INTERVAL '1 day' OR consumed_at<NOW()-INTERVAL '1 day'"
  );

  const known = await query("SELECT storage_key FROM verification_documents WHERE storage_ciphertext IS NULL");
  const knownFiles = new Set(known.rows.map((row) => row.storage_key));
  let orphaned = 0;
  const entries = await fs.readdir(storageRoot, { withFileTypes: true });
  const retentionMs = Math.max(1, Number(process.env.KYC_RETENTION_DAYS || 7)) * 86400000;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const isEncryptedEvidence = /^[a-f0-9-]{36}\.jpg\.enc$/i.test(entry.name) && !knownFiles.has(entry.name);
    const isAbandonedOcrTemp = /^[a-f0-9-]{36}\.ocr\.jpg$/i.test(entry.name);
    if (!isEncryptedEvidence && !isAbandonedOcrTemp) continue;
    const fullPath = path.join(storageRoot, entry.name);
    const stat = await fs.stat(fullPath).catch(() => null);
    if (stat && Date.now() - stat.mtimeMs > retentionMs) {
      await fs.unlink(fullPath).catch(() => {});
      orphaned += 1;
    }
  }

  const result = {
    expiredReviews: expired.length,
    removedOrphanedFiles: orphaned,
    purgedOtpChallenges: otp.rowCount,
    purgedSignupChallenges: signupOtp.rowCount,
    ranAt: new Date().toISOString()
  };
  console.log("Meza KYC cleanup:", JSON.stringify(result));
  return result;
}
