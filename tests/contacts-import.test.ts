/**
 * CRM import tests (SOW F13): CSV robustness + dedupe correctness.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { dedupeContact, normEmail, normPhone, parseCsv, rowsToContacts } from "../lib/contacts/import";

test("CSV parser handles quotes, embedded commas, CRLF and newlines in fields", () => {
  const rows = parseCsv('name,company,email,phone\r\n"Doe, John","Acme, Ltd.",john@acme.com,+1 (555) 0100\r\n"Multi\nLine Name",Beta,b@beta.io,0049 170 555');
  assert.equal(rows.length, 3);
  assert.equal(rows[1][0], "Doe, John");
  assert.equal(rows[1][1], "Acme, Ltd.");
  assert.equal(rows[2][0], "Multi\nLine Name");
});

test("header mapping finds columns by name in any order", () => {
  const rows = [
    ["Company", "Email", "Contact Person", "Mobile"],
    ["Acme", "a@acme.com", "Jane Doe", "+1 555 0100"],
  ];
  const c = rowsToContacts(rows);
  assert.equal(c.length, 1);
  assert.equal(c[0].company, "Acme");
  assert.equal(c[0].email, "a@acme.com");
  assert.equal(c[0].name, "Jane Doe");
  assert.equal(c[0].phone, "+15550100");
});

test("normalization: email lowercases, phone strips to digits/+", () => {
  assert.equal(normEmail("  Jane@ACME.com "), "jane@acme.com");
  assert.equal(normPhone("+1 (555) 010-2233"), "+15550102233");
  assert.equal(normPhone("0049 170 555 666"), "+49170555666");
});

test("dedupe merges on email or phone, inserts otherwise", () => {
  const existing = [
    { id: "c1", name: "Jane", channel_ids: { email: ["jane@acme.com"], wa: [] } },
    { id: "c2", name: "Bob", channel_ids: { email: [], wa: ["+15550100"] } },
  ];
  const merge = dedupeContact({ name: "J Doe", company: "Acme", email: "JANE@acme.com", phone: "", role: "" }, existing);
  assert.equal(merge.action, "merge");
  assert.equal(merge.existing_id, "c1");
  const mergePhone = dedupeContact({ name: "B", company: "", email: "", phone: "+1 (555) 0100", role: "" }, existing);
  assert.equal(mergePhone.existing_id, "c2");
  const insert = dedupeContact({ name: "New", company: "", email: "new@x.io", phone: "", role: "" }, existing);
  assert.equal(insert.action, "insert");
});
