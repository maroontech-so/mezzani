import test from "node:test";
import assert from "node:assert/strict";
import { evaluateOcr } from "../src/services/verification.js";

test("OCR assessment recognises name, institution, registration and current academic year", () => {
  const year = new Date().getFullYear();
  const raw = [
    "UNIVERSITY OF NAIROBI",
    "PRINCE MICAH",
    "REGISTRATION NO: S13/04521/23",
    "ACADEMIC YEAR " + year + "/" + (year + 1)
  ].join("\n");

  const institution = {
    name: "University of Nairobi",
    aliases: ["UON"],
    registration_patterns: ["\\bS13\\s?[/.-]\\s?04521\\s?[/.-]\\s?23\\b"]
  };

  const result = evaluateOcr(raw, "Prince Micah", institution, "S13/04521/23");
  assert.equal(result.passed, true);
  assert.equal(result.outcome, "likely_match");
  assert.equal(result.confidence, 100);
});

test("OCR assessment routes incomplete or unrelated documents to manual review", () => {
  const result = evaluateOcr(
    "A handwritten note with no institution details",
    "Prince Micah",
    {
      name: "University of Nairobi",
      aliases: ["UON"],
      registration_patterns: ["\\bS13/04521/23\\b"]
    },
    "S13/04521/23"
  );
  assert.equal(result.passed, false);
  assert.ok(result.reasons.length >= 3);
});


test("OCR accepts a 50 percent name-token match when institution and registration number match", () => {
  const year = new Date().getFullYear();
  const result = evaluateOcr(
    "UNIVERSITY OF NAIROBI\nPRINCE\nREGISTRATION NO S13/04521/23\nACADEMIC YEAR " + year,
    "Prince Micah",
    { name: "University of Nairobi", aliases: ["UON"], registration_patterns: [] },
    "S13/04521/23"
  );
  assert.equal(result.confidence, 50);
  assert.equal(result.matchedNameTokens, 1);
  assert.equal(result.institutionFound, true);
  assert.equal(result.registrationNumberFound, true);
  assert.equal(result.passed, true);
});

test("OCR tolerates a common single-character name read error but rejects an unrecognised institution", () => {
  const result = evaluateOcr(
    "UNIVERSITY OF NAIROBI\nPR1NCE MICAH\nREGISTRATION NO S13/04521/23",
    "Prince Micah",
    { name: "University of Nairobi", aliases: [], registration_patterns: [] },
    "S13/04521/23"
  );
  assert.equal(result.passed, true);
  assert.equal(result.confidence, 100);

  const unknown = evaluateOcr(
    "A DIFFERENT COLLEGE\nPRINCE\nREGISTRATION NO S13/04521/23",
    "Prince Micah",
    { name: "University of Nairobi", aliases: [], registration_patterns: [] },
    "S13/04521/23"
  );
  assert.equal(unknown.passed, false);
  assert.ok(unknown.reasons.includes("institution_name_not_found"));
});
