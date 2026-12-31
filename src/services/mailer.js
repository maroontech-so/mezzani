import nodemailer from "nodemailer";

export async function sendMail({ to, subject, text, html }) {
  const resendConfigured = Boolean(process.env.RESEND_API_KEY && process.env.RESEND_FROM);
  if (resendConfigured) {
    let response;
    try {
      response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + process.env.RESEND_API_KEY,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ from: process.env.RESEND_FROM, to, subject, text, html }),
        signal: AbortSignal.timeout(12000)
      });
    } catch (error) {
      console.error("Resend email request failed:", error.message);
      throw Object.assign(new Error("Meza could not reach the Resend email service. Retry shortly."), { status: 502, code: "RESEND_UNAVAILABLE" });
    }
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = String(payload?.message || payload?.error || "Resend returned HTTP " + response.status).slice(0, 180);
      console.error("Resend rejected an email:", { status: response.status, name: payload?.name || null, message });
      throw Object.assign(new Error("Resend could not send the email: " + message), { status: 502, code: "RESEND_REJECTED" });
    }
    return { provider: "resend", id: payload.id || null };
  }

  const smtpConfigured = Boolean(
    process.env.SMTP_ALLOWED === "true" &&
    process.env.SMTP_HOST &&
    process.env.SMTP_USER &&
    process.env.SMTP_PASS
  );
  if (!smtpConfigured) {
    throw Object.assign(new Error("Email delivery is not configured. Add RESEND_API_KEY and RESEND_FROM for Resend."), { status: 503, code: "EMAIL_NOT_CONFIGURED" });
  }
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: String(process.env.SMTP_SECURE).toLowerCase() === "true",
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    connectionTimeout: 12000,
    greetingTimeout: 12000,
    socketTimeout: 15000
  });
  await transporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to,
    subject,
    text,
    html
  });
  return { provider: "smtp" };
}
