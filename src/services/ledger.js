import crypto from "node:crypto";
import { query, withTransaction } from "../db/index.js";

const SYSTEM_ACCOUNTS = [
  ["ASSET_COLLECTIONS", "Paylix collection channel clearing", "asset"],
  ["ASSET_PAYOUT_WALLET", "Paylix payout wallet", "asset"],
  ["ASSET_SERVICE_WALLET", "Paylix service-fee wallet", "asset"],
  ["EXPENSE_PAYLIX_FEES", "Paylix transaction processing fees", "expense"],
  ["FUND_MEALS", "Meal-support funds available for allocation", "liability"],
  ["PAYOUTS_PAYABLE", "Student payouts reserved and awaiting settlement", "liability"],
  ["PAYOUT_PROVIDER_RESERVED", "Paylix payout-wallet funds reserved for submitted transfers", "liability"],
  ["OPERATING_FUNDING", "External operating funding control", "equity"]
];

export async function ensureSystemAccounts() {
  for (const [code, label, kind] of SYSTEM_ACCOUNTS) {
    await query("INSERT INTO ledger_accounts(code,label,kind) VALUES($1,$2,$3) ON CONFLICT(code) DO UPDATE SET label=EXCLUDED.label", [code, label, kind]);
  }
}

export async function ensureStudentWallet(client, userId) {
  const result = await client.query(
    "INSERT INTO ledger_accounts(code,label,kind,owner_user_id) VALUES($1,$2,'liability',$3) ON CONFLICT(owner_user_id) WHERE owner_user_id IS NOT NULL DO UPDATE SET label=EXCLUDED.label RETURNING id,code",
    ["STUDENT:" + userId, "Student meal-support wallet", userId]
  );
  return result.rows[0];
}

export async function accountByCode(client, code) {
  const result = await client.query("SELECT id,code,kind FROM ledger_accounts WHERE code=$1", [code]);
  if (!result.rowCount) throw new Error("Ledger account " + code + " is missing.");
  return result.rows[0];
}

export async function postJournal(client, { reference, eventType, description, metadata = {}, entries }) {
  if (!Array.isArray(entries) || entries.length < 2) throw new Error("A journal requires at least two entries.");
  const debit = entries.filter((entry) => entry.side === "debit").reduce((sum, entry) => sum + Number(entry.amount), 0);
  const credit = entries.filter((entry) => entry.side === "credit").reduce((sum, entry) => sum + Number(entry.amount), 0);
  if (debit !== credit || debit <= 0) throw new Error("Unbalanced ledger journal.");

  const accountIds = [...new Set(entries.map((entry) => entry.accountId))].sort();
  const lockedAccounts = await client.query("SELECT id FROM ledger_accounts WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE", [accountIds]);
  if (lockedAccounts.rowCount !== accountIds.length) throw new Error("A ledger account does not exist.");
  const existing = await client.query("SELECT id FROM ledger_transactions WHERE reference=$1", [reference]);
  if (existing.rowCount) return existing.rows[0].id;

  const journal = await client.query(
    "INSERT INTO ledger_transactions(reference,event_type,description,metadata) VALUES($1,$2,$3,$4) RETURNING id",
    [reference, eventType, description, metadata]
  );
  const transactionId = journal.rows[0].id;
  for (const entry of entries) {
    await client.query("INSERT INTO ledger_entries(transaction_id,account_id,side,amount_kes) VALUES($1,$2,$3,$4)", [transactionId, entry.accountId, entry.side, entry.amount]);
  }
  return transactionId;
}

export async function getAccountBalance(accountId, client = null) {
  const runner = client || { query };
  const result = await runner.query(
    "SELECT a.kind,COALESCE(SUM(CASE WHEN a.kind IN ('asset','expense') AND e.side='debit' THEN e.amount_kes WHEN a.kind IN ('asset','expense') AND e.side='credit' THEN -e.amount_kes WHEN a.kind NOT IN ('asset','expense') AND e.side='credit' THEN e.amount_kes ELSE -e.amount_kes END),0)::bigint AS balance FROM ledger_accounts a LEFT JOIN ledger_entries e ON e.account_id=a.id WHERE a.id=$1 GROUP BY a.kind",
    [accountId]
  );
  return Number(result.rows[0]?.balance || 0);
}

export async function getWalletBalance(userId) {
  return withTransaction(async (client) => {
    const wallet = await ensureStudentWallet(client, userId);
    return getAccountBalance(wallet.id, client);
  });
}

export async function allocateMealFunds({ userId, amount, actorUid, note = "" }) {
  return withTransaction(async (client) => {
    const userResult = await client.query("SELECT id,verification_status FROM users WHERE id=$1 FOR UPDATE", [userId]);
    if (!userResult.rowCount || userResult.rows[0].verification_status !== "approved") {
      const error = new Error("Only approved students can receive an allocation.");
      error.status = 409;
      throw error;
    }
    const fund = await accountByCode(client, "FUND_MEALS");
    const wallet = await ensureStudentWallet(client, userId);
    const lockIds = [fund.id,wallet.id].sort();
    const locked = await client.query("SELECT id FROM ledger_accounts WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE", [lockIds]);
    if (locked.rowCount !== lockIds.length) throw new Error("A ledger account is missing.");
    if ((await getAccountBalance(fund.id, client)) < amount) {
      const error = new Error("The unallocated meal-support fund is insufficient.");
      error.status = 409;
      throw error;
    }
    const reference = "allocation:" + crypto.randomUUID();
    await postJournal(client, {
      reference,
      eventType: "student_allocation",
      description: "Meal-support allocation to student wallet",
      metadata: { userId, actorUid, note },
      entries: [
        { accountId: fund.id, side: "debit", amount },
        { accountId: wallet.id, side: "credit", amount }
      ]
    });
    await client.query("INSERT INTO audit_logs(actor_firebase_uid,action,subject_type,subject_id,metadata) VALUES($1,'student.allocation','user',$2,$3)", [actorUid, userId, { amount, note }]);
    return { allocated: amount, balance: await getAccountBalance(wallet.id, client) };
  });
}
