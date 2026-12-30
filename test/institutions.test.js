import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const records = JSON.parse(fs.readFileSync(path.join(root, "src", "config", "institutions.json"), "utf8"));
const expected = {
  public_chartered: 36,
  private_chartered: 33,
  specialized_public: 5,
  public_constituent_college: 7,
  private_constituent_college: 2,
  letter_of_interim_authority: 6
};

test("CUE register contains all 89 records in the published recognition categories", () => {
  assert.equal(records.length, 89);
  const actual = records.reduce((result, item) => {
    result[item.kind] = (result[item.kind] || 0) + 1;
    return result;
  }, {});
  assert.deepEqual(actual, expected);
});

test("institution codes and names are unique and every record has a source", () => {
  const codes = records.map((item) => item.code);
  const names = records.map((item) => item.name.toLowerCase());
  assert.equal(new Set(codes).size, records.length);
  assert.equal(new Set(names).size, records.length);
  for (const item of records) {
    assert.ok(item.name.trim().length >= 4);
    assert.ok(item.code.trim().length >= 2);
    assert.ok(item.sourceUrl.startsWith("https://"));
    assert.ok(Array.isArray(item.domains));
    assert.ok(Array.isArray(item.registrationPatterns));
    for (const pattern of item.registrationPatterns) assert.doesNotThrow(() => new RegExp(pattern));
  }
});

test("only institutions with verified domains are marked for automatic institutional email verification", () => {
  const withDomains = records.filter((item) => item.domains.length > 0);
  const withoutDomains = records.filter((item) => item.domains.length === 0);
  assert.equal(withDomains.length, 86);
  assert.equal(withoutDomains.length, 3);
  assert.deepEqual(
    withoutDomains.map((item) => item.name).sort(),
    ["East Kenya Integrated University", "Kerio Valley University College", "Nyandarua University College"].sort()
  );
  for (const item of withDomains) {
    for (const domain of item.domains) {
      assert.match(domain, /^[a-z0-9.-]+\.[a-z]{2,}$/);
    }
  }
});
