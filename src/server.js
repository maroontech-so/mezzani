import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import express from "express";
import helmet from "helmet";
import cors from "cors";
import { rateLimit } from "express-rate-limit";
import { fileURLToPath } from "node:url";
import apiRouter, { processPaylixCallback } from "./routes/api.js";
import { migrateDatabase } from "./db/migrate.js";
import { getPool, query, closePool } from "./db/index.js";
import { ensureSystemAccounts } from "./services/ledger.js";
import { initializeFirebase } from "./middleware/auth.js";
import { runKycCleanup } from "./services/cleanup.js";
import { seedInstitutions } from "./db/seed.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const app = express();
const port = Number(process.env.PORT || 10000);

app.set("trust proxy", process.env.TRUST_PROXY === "false" ? false : 1);
app.disable("x-powered-by");
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
app.use(cors({
  origin(origin, callback) {
    if (!origin) return callback(null, true);
    const allowed = (process.env.CORS_ORIGINS || process.env.APP_BASE_URL || "http://localhost:10000")
      .split(",").map((item) => item.trim()).filter(Boolean);
    callback(null, allowed.includes(origin));
  },
  methods: ["GET","POST","PATCH","OPTIONS"],
  allowedHeaders: ["Content-Type","Authorization"],
  credentials: false
}));

const apiLimiter = rateLimit({ windowMs: 60 * 1000, limit: 120, standardHeaders: "draft-8", legacyHeaders: false });
const donationLimiter = rateLimit({ windowMs: 10 * 60 * 1000, limit: 8, standardHeaders: "draft-8", legacyHeaders: false, message: { error: "RATE_LIMITED", message: "Too many payment requests. Please wait before trying again." } });
const feedbackLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, standardHeaders: "draft-8", legacyHeaders: false, message: { error: "RATE_LIMITED", message: "Too many feedback submissions. Please try again later." } });
const signupKycLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "RATE_LIMITED", message: "Too many student ID submissions from this network. Try again in 15 minutes." }
});
app.use("/api", apiLimiter);
app.use("/api/feedback", feedbackLimiter);
app.use("/api/signup/kyc/submit", signupKycLimiter);

app.post("/api/paylix/callback", express.raw({ type: "application/json", limit: "64kb" }), async (req, res, next) => {
  try {
    if (!Buffer.isBuffer(req.body)) return res.status(400).send("Expected raw JSON body.");
    const result = await processPaylixCallback(req.body, req.get("Paylix-Signature"), req.get("Paylix-Event"));
    res.status(200).json({ received: true, duplicate: Boolean(result.duplicate) });
  } catch (error) {
    next(error);
  }
});

app.use(express.json({ limit: "64kb" }));
app.use("/api/donations/stk", donationLimiter);
app.use("/api", apiRouter);

const sendHtml = (filename) => (req, res) => {
  res.setHeader("Cache-Control", "no-cache, max-age=0, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.sendFile(filename);
};
app.get("/", sendHtml(path.join(root, "index.html")));
app.get("/index.html", sendHtml(path.join(root, "index.html")));
app.get("/admin", sendHtml(path.join(root, "public", "admin.html")));
app.get("/admin.html", sendHtml(path.join(root, "public", "admin.html")));
app.get("/signup", sendHtml(path.join(root, "public", "signup.html")));
app.get("/signup.html", sendHtml(path.join(root, "public", "signup.html")));
for (const filename of ["students image.jpeg","food.jpeg","food-clean.jpeg"]) {
  app.get("/" + encodeURIComponent(filename), (req, res) => res.sendFile(path.join(root, filename)));
}
app.use("/assets", express.static(path.join(root, "public", "assets"), {
  dotfiles: "deny",
  fallthrough: false,
  immutable: false,
  maxAge: process.env.NODE_ENV === "production" ? "7d" : 0,
  setHeaders(res, filePath) {
    const extension = path.extname(filePath).toLowerCase();
    if ([".js",".mjs",".css",".html",".json",".map"].includes(extension)) {
      res.setHeader("Cache-Control", "no-cache, max-age=0, must-revalidate");
    } else if ([".webp",".avif",".jpg",".jpeg",".png",".svg",".woff",".woff2",".ttf"].includes(extension)) {
      res.setHeader("Cache-Control", "public, max-age=604800");
    }
  }
}));

app.use("/api", (req, res) => res.status(404).json({ error: "NOT_FOUND", message: "API endpoint not found." }));
app.use((req, res, next) => {
  if (req.method === "GET" && !req.path.startsWith("/api/") && !path.extname(req.path)) return res.sendFile(path.join(root, "index.html"));
  next();
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const requestId = crypto.randomUUID();
  if (error instanceof SyntaxError && "body" in error) {
    return res.status(400).json({ error: "INVALID_JSON", message: "Request body must be valid JSON.", requestId });
  }
  if (error.name === "ZodError") {
    return res.status(400).json({ error: "VALIDATION_ERROR", message: error.issues?.[0]?.message || "Check the submitted information.", requestId });
  }
  if (error.code === "LIMIT_FILE_SIZE") {
    return res.status(400).json({ error: "FILE_TOO_LARGE", message: "The uploaded image must not exceed 5 MB.", requestId });
  }
  if (error.code === "LIMIT_UNEXPECTED_FILE") {
    return res.status(400).json({ error: "UNEXPECTED_FILE", message: "Upload one supported student proof image.", requestId });
  }
  const status = Number(error.status || 500);
  const code = status >= 500 ? "INTERNAL_ERROR" : (error.code || "REQUEST_ERROR");
  if (status >= 500) console.error(JSON.stringify({ level:"error", requestId, method:req.method, path:req.path, code:error.code || "UNHANDLED", message:error.message }));
  res.status(status).json({
    error: code,
    message: status >= 500 ? "The request could not be completed. Reference: " + requestId : error.message,
    requestId
  });
});

async function start() {
  await migrateDatabase();
  await seedInstitutions();
  await ensureSystemAccounts();
  await fs.mkdir(process.env.KYC_STORAGE_DIR || path.resolve(root, ".private/kyc"), { recursive: true, mode: 0o700 });
  initializeFirebase();
  await query("SELECT 1");
  app.listen(port, "0.0.0.0", () => console.log("Meza API listening on port " + port));
  runKycCleanup().catch((error) => console.error("Initial KYC cleanup failed:", error.message));
  // Run cleanup in the web service because Render Cron Jobs cannot mount a persistent disk.
  const cleanupTimer = setInterval(() => {
    runKycCleanup().catch((error) => console.error("Scheduled KYC cleanup failed:", error.message));
  }, 6 * 60 * 60 * 1000);
  cleanupTimer.unref();
}

start().catch(async (error) => {
  console.error("Meza could not start:", error);
  await closePool().catch(() => {});
  process.exit(1);
});

process.on("SIGTERM", async () => { await closePool(); process.exit(0); });
process.on("SIGINT", async () => { await closePool(); process.exit(0); });
