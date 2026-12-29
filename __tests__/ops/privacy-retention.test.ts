import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("migration maps terminal UGC complaints to immutable three-year retention", () => {
  const migration = readFileSync(
    new URL(
      "../../supabase/migrations/008904_privacy_retention_controls.sql",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(migration, /consumer_dispute_source_mapped', true/);
  assert.match(
    migration,
    /external_consumer_complaint_manual_retention_runbook/,
  );
  assert.match(migration, /delete from public\.content_reports/i);
  assert.match(migration, /report_terminal_clock_immutable/);
  assert.match(
    migration,
    /retention_terminal_at >= p_as_of - interval '3 years'/,
  );
  assert.match(migration, /content_report_payload_digest/);
  assert.match(migration, /extensions\.gen_salt\('bf', 10\)/);
  assert.match(migration, /report_id = null/);
  assert.match(
    migration,
    /limit greatest\(p_limit - v_content_report_attempted, 0\)/,
  );
  assert.match(migration, /limit 1001/g);
  assert.match(
    migration,
    /payment_retention_monthly_aggregates[\s\S]*primary key \(month_utc, provider, terminal_status, is_test\)/,
  );
});
