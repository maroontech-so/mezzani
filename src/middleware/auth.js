import crypto from "node:crypto";
import admin from "firebase-admin";
import { query } from "../db/index.js";

let firebaseReady = false;

export function initializeFirebase() {
  if (firebaseReady) return;
  let serviceAccount;
  try {
    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    else if (process.env.FIREBASE_SERVICE_ACCOUNT_BASE64) {
      serviceAccount = JSON.parse(Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_BASE64, "base64").toString("utf8"));
    }
  } catch {
    throw new Error("Firebase service account environment variable is not valid JSON.");
  }

  if (!admin.apps.length) {
    if (serviceAccount) {
      serviceAccount.private_key = String(serviceAccount.private_key || "").replace(/\\n/g, "\n");
      admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    } else if (process.env.FIREBASE_PROJECT_ID) {
      admin.initializeApp({ credential: admin.credential.applicationDefault(), projectId: process.env.FIREBASE_PROJECT_ID });
    } else {
      console.warn("Firebase Admin is not configured. Authenticated endpoints will return 503.");
      return;
    }
  }
  firebaseReady = true;
}

function adminUidSet() {
  return new Set((process.env.ADMIN_FIREBASE_UIDS || "").split(",").map((value) => value.trim()).filter(Boolean));
}

export async function upsertAuthenticatedUser(decoded) {
  const uid = decoded.uid;
  const email = decoded.email ? String(decoded.email).toLowerCase() : null;
  const displayName = decoded.name || decoded.displayName || null;
  const role = adminUidSet().has(uid) ? "admin" : "student";
  const emailVerified = decoded.email_verified === true;
  const publicHandle = "c-" + crypto.createHash("sha256").update(uid).digest("hex").slice(0, 12);
  const result = await query(
    "INSERT INTO users(firebase_uid,email,display_name,public_handle,role,firebase_email_verified_at) VALUES($1,$2,$3,$4,$5,CASE WHEN $6::boolean THEN NOW() ELSE NULL END) ON CONFLICT(firebase_uid) DO UPDATE SET email=COALESCE(EXCLUDED.email,users.email),display_name=COALESCE(EXCLUDED.display_name,users.display_name),firebase_email_verified_at=CASE WHEN EXCLUDED.email IS NULL THEN users.firebase_email_verified_at WHEN EXCLUDED.email IS DISTINCT FROM users.email THEN EXCLUDED.firebase_email_verified_at WHEN EXCLUDED.firebase_email_verified_at IS NOT NULL THEN COALESCE(users.firebase_email_verified_at,EXCLUDED.firebase_email_verified_at) ELSE users.firebase_email_verified_at END,role=EXCLUDED.role,updated_at=NOW() RETURNING *",
    [uid, email, displayName, publicHandle, role, emailVerified]
  );
  return result.rows[0];
}

export async function optionalAuth(req, res, next) {
  const header = req.get("authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return next();
  try {
    if (!admin.apps.length) initializeFirebase();
    if (!admin.apps.length) return res.status(503).json({ error: "AUTH_NOT_CONFIGURED", message: "Firebase Authentication is not configured on the server." });
    const decoded = await admin.auth().verifyIdToken(match[1], true);
    req.firebaseUser = decoded;
    req.user = await upsertAuthenticatedUser(decoded);
    return next();
  } catch (error) {
    console.error("Optional authentication rejected:", error.message);
    return res.status(401).json({ error: "INVALID_AUTH", message: "Your signed-in session is invalid or expired. Sign in again." });
  }
}

export async function requireAuth(req, res, next) {
  let decoded;
  try {
    if (!admin.apps.length) initializeFirebase();
    if (!admin.apps.length) {
      return res.status(503).json({
        error: "AUTH_NOT_CONFIGURED",
        message: "Firebase Authentication is not configured on the server."
      });
    }
    const header = req.get("authorization") || "";
    const match = header.match(/^Bearer\s+(.+)$/i);
    if (!match) {
      return res.status(401).json({ error: "AUTH_REQUIRED", message: "Sign in to continue." });
    }
    decoded = await admin.auth().verifyIdToken(match[1], true);
  } catch (error) {
    console.error(JSON.stringify({
      level: "warn",
      event: "firebase_authentication_rejected",
      code: error?.code || "INVALID_TOKEN",
      message: error?.message || "Firebase rejected the supplied ID token."
    }));
    return res.status(401).json({
      error: "INVALID_AUTH",
      message: "Firebase could not validate your sign-in session. Sign in again and retry."
    });
  }

  req.firebaseUser = decoded;
  try {
    req.user = await upsertAuthenticatedUser(decoded);
    return next();
  } catch (error) {
    // Database or profile-sync failures are server errors, not invalid Firebase credentials.
    return next(error);
  }
}

export function requireAdmin(req, res, next) {
  if (req.user?.role !== "admin") return res.status(403).json({ error: "ADMIN_REQUIRED", message: "Administrator access is required." });
  next();
}

export async function audit(req, action, subjectType = null, subjectId = null, metadata = {}) {
  await query(
    "INSERT INTO audit_logs(actor_user_id,actor_firebase_uid,action,subject_type,subject_id,metadata) VALUES($1,$2,$3,$4,$5,$6)",
    [req.user?.id || null, req.firebaseUser?.uid || null, action, subjectType, subjectId ? String(subjectId) : null, metadata]
  );
}

export function firebaseClientConfig() {
  const projectId = process.env.FIREBASE_PROJECT_ID || "";
  return {
    apiKey: process.env.FIREBASE_WEB_API_KEY || "",
    authDomain: process.env.FIREBASE_AUTH_DOMAIN || (projectId ? projectId + ".firebaseapp.com" : ""),
    projectId,
    appId: process.env.FIREBASE_APP_ID || ""
  };
}


export async function markFirebaseEmailVerified(uid) {
  if (!uid) throw new Error("A Firebase user ID is required to mark the verified email.");
  initializeFirebase();
  if (!admin.apps.length) throw new Error("Firebase Admin is not configured.");
  return admin.auth().updateUser(uid, { emailVerified: true });
}
