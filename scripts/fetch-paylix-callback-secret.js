import "dotenv/config";

const apiKey = process.env.PAYLIX_API_KEY;
if (!apiKey) {
  console.error("PAYLIX_API_KEY is required.");
  process.exit(1);
}

const base = (process.env.PAYLIX_API_BASE || "https://api.paylix.co.ke/v1/mpesa").replace(/\/$/,"");
const response = await fetch(base + "/webhooks/callback-secret", {
  headers: { Authorization: "Bearer " + apiKey, Accept: "application/json" },
  signal: AbortSignal.timeout(15000)
});
const payload = await response.json().catch(() => ({}));
if (!response.ok || payload.success === false) {
  console.error("Paylix callback-secret request failed:", payload.message || response.statusText);
  process.exit(1);
}
const secret = payload.data?.secret || payload.data?.callback_secret || payload.secret;
if (typeof secret !== "string" || !secret.startsWith("whsec_")) {
  console.error("Paylix response did not contain a callback secret in a recognised field.");
  process.exit(1);
}
console.log("Store this value in Render as PAYLIX_CALLBACK_SECRET. Do not commit or share it.");
console.log(secret);
