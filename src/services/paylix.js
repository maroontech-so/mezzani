import { signPaylixRequest } from "./security.js";

const apiBase = () => (process.env.PAYLIX_API_BASE || "https://api.paylix.co.ke/v1/mpesa").replace(/\/$/, "");

export function paylixConfigured() {
  return Boolean(process.env.PAYLIX_API_KEY && process.env.PAYLIX_CALLBACK_SECRET && process.env.PAYLIX_CHANNEL_ID && process.env.PAYLIX_CALLBACK_URL?.startsWith("https://"));
}

export async function paylixRequest(method, apiPath, body = null, idempotencyKey = null) {
  if (!process.env.PAYLIX_API_KEY) {
    const error = new Error("Paylix is not configured. Add PAYLIX_API_KEY in Render.");
    error.status = 503;
    throw error;
  }

  const rawBody = body === null ? "" : JSON.stringify(body);
  const headers = { Authorization: "Bearer " + process.env.PAYLIX_API_KEY, Accept: "application/json" };
  if (body !== null) headers["Content-Type"] = "application/json";
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  if (process.env.PAYLIX_REQUEST_SIGNING_SECRET && idempotencyKey) {
    const signingPath = new URL(apiBase() + apiPath).pathname;
    headers["Paylix-Signature"] = signPaylixRequest(method, signingPath, idempotencyKey, rawBody, process.env.PAYLIX_REQUEST_SIGNING_SECRET);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Number(process.env.PAYLIX_TIMEOUT_MS || 20000));
  try {
    const response = await fetch(apiBase() + apiPath, {
      method,
      headers,
      body: body === null ? undefined : rawBody,
      signal: controller.signal
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload.success === false) {
      const error = new Error(payload.message || payload.error?.message || ("Paylix returned HTTP " + response.status + "."));
      error.status = response.status;
      error.providerCode = payload.code || payload.error?.code;
      error.providerPayload = payload;
      throw error;
    }
    return payload.data ?? payload;
  } catch (error) {
    if (error.name === "AbortError") {
      const timeoutError = new Error("Paylix request timed out. Provider acceptance is unknown; reconcile before retrying.");
      timeoutError.status = 504;
      timeoutError.ambiguous = true;
      throw timeoutError;
    }
    if (error instanceof TypeError) {
      const networkError = new Error("Could not reach Paylix. Provider acceptance is unknown; reconcile before retrying.");
      networkError.status = 503;
      networkError.ambiguous = true;
      throw networkError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export async function initiateStk({ amount, phone, reference, description }) {
  if (!process.env.PAYLIX_CHANNEL_ID) {
    const error = new Error("PAYLIX_CHANNEL_ID is missing. Configure your Meza collection channel.");
    error.status = 503;
    throw error;
  }
  return paylixRequest("POST", "/stk-initiate", {
    amount,
    phone_number: phone,
    channel_id: Number(process.env.PAYLIX_CHANNEL_ID),
    external_reference: reference,
    description,
    callback_url: process.env.PAYLIX_CALLBACK_URL
  }, reference);
}

export async function initiatePayout({ amount, phone, reference, idempotencyKey }) {
  return paylixRequest("POST", "/payout", {
    amount,
    phone_number: phone,
    payment_type: "business",
    remarks: "Meza student meal support",
    external_reference: reference,
    description: "Student meal-support payout",
    callback_url: process.env.PAYLIX_CALLBACK_URL
  }, idempotencyKey);
}

export async function getPaylixTransaction(transactionId) {
  return paylixRequest("GET", "/transactions/" + encodeURIComponent(transactionId));
}

export async function initiatePayoutWalletTopup({ amount, phone, reference, wallet = "payout" }) {
  if (!["payout","service"].includes(wallet)) throw new Error("Paylix wallet must be payout or service.");
  return paylixRequest("POST", "/wallet/topup", {
    amount,
    phone_number: phone,
    wallet,
    external_reference: reference,
    callback_url: process.env.PAYLIX_CALLBACK_URL
  }, reference);
}
