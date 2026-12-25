// SPDX-License-Identifier: MIT
import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { csvCell } from "../src/dashboard/csv";
import { D1Storage } from "../src/storage/d1";
import { ingestStatements } from "../src/xapi/ingest";
import { bridgeSession } from "./fixtures/bridge-session";
import { ADMIN } from "./helpers";

const IRI = "https://example.org/x/export-quiz";

beforeAll(async () => {
  await ingestStatements(new D1Storage(env.DB), bridgeSession(IRI, "ccccccc1-3333-4444-8555-ccccccccccc1"));
});

describe("csvCell", () => {
  it("quotes and doubles embedded quotes", () =>
    expect(csvCell('say "hi", ok')).toBe('"say ""hi"", ok"'));
  it("guards formula injection", () => {
    for (const v of ["=1+1", "+SUM(A1)", "-2", "@cmd"]) {
      expect(csvCell(v).startsWith('"\'')).toBe(true);
    }
  });
  it("guards formula injection even with leading whitespace", () => {
    expect(csvCell(" =1+1").startsWith('"\''), '" =1+1" not guarded').toBe(true);
    expect(csvCell("\t=SUM(A1)").startsWith('"\''), '"\\t=SUM(A1)" not guarded').toBe(true);
  });
  it("does not guard benign leading-whitespace values", () => {
    const out = csvCell(" hello");
    expect(out.startsWith("\"'")).toBe(false);
  });
  it("renders null as empty", () => expect(csvCell(null)).toBe(""));
});

describe("exports", () => {
  it("serves the roster CSV with headers and data", async () => {
    const res = await SELF.fetch(
      `https://proof.test/dashboard/activity.csv?iri=${encodeURIComponent(IRI)}`,
      { headers: ADMIN },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("Content-Disposition")).toContain("attachment");
    const body = await res.text();
    expect(body).toContain("label,status,score_raw,score_max,last_seen");
    expect(body).toContain("Lea R.");
    expect(body).toContain("completed");
  });

  it("serves raw statements JSON", async () => {
    const res = await SELF.fetch(
      `https://proof.test/dashboard/activity.json?iri=${encodeURIComponent(IRI)}`,
      { headers: ADMIN },
    );
    expect(res.status).toBe(200);
    const arr = (await res.json()) as Record<string, unknown>[];
    expect(arr.length).toBeGreaterThanOrEqual(5);
    expect(arr.every((s) => typeof s.actor === "object")).toBe(true);
  });

  it("downloads every learner past 500 when no page is requested", async () => {
    const iri = "https://example.org/x/large-roster";
    await env.DB.batch([
      env.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 501)
         INSERT INTO learners (id, identity) SELECT 'large-' || i, 'large-' || i FROM n`,
      ),
      env.DB.prepare(
        `INSERT INTO statements (id, raw, verb, activity_iri, learner_id, timestamp, stored)
         SELECT 'statement-' || id, '{}', 'http://adlnet.gov/expapi/verbs/initialized', ?, id,
                '2026-07-02T10:00:00.000Z', '2026-07-02T10:00:00.000Z'
         FROM learners WHERE identity LIKE 'large-%'`,
      ).bind(iri),
    ]);
    const download = async (page = "") => {
      const res = await SELF.fetch(
        `https://proof.test/dashboard/activity.csv?iri=${encodeURIComponent(iri)}${page}`,
        { headers: ADMIN },
      );
      const lines = (await res.text()).trimEnd().split("\r\n");
      return { learners: new Set(lines.slice(1)).size, hasMore: res.headers.get("X-Has-More") };
    };
    expect(await download()).toEqual({ learners: 501, hasMore: "false" });
    expect(await download("&page=1")).toEqual({ learners: 500, hasMore: "true" });
    expect(await download("&page=2")).toEqual({ learners: 1, hasMore: "false" });
  });

  it("links every part of a JSON export that is longer than one file", async () => {
    const iri = "https://example.org/x/many-statements";
    await env.DB.batch([
      env.DB.prepare("INSERT INTO activities (iri, name) VALUES (?, 'Many statements')").bind(iri),
      env.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
         INSERT INTO statements (id, raw, verb, activity_iri, timestamp, stored)
         SELECT 'many-' || i, '{}', 'http://adlnet.gov/expapi/verbs/initialized', ?,
                '2026-07-02T10:00:00.000Z', '2026-07-02T10:00:00.000Z' FROM n`,
      ).bind(iri),
    ]);
    const page = async () => (await SELF.fetch(
      `https://proof.test/dashboard/activity?iri=${encodeURIComponent(iri)}`,
      { headers: ADMIN },
    )).text();
    expect(await page()).toContain(">Download JSON</a>");

    await env.DB.prepare(
      `INSERT INTO statements (id, raw, verb, activity_iri, timestamp, stored)
       VALUES ('many-child', '{}', 'http://adlnet.gov/expapi/verbs/progressed', ?,
               '2026-07-02T10:00:00.000Z', '2026-07-02T10:00:00.000Z')`,
    ).bind(`${iri}/steps/one`).run();
    const html = await page();
    expect(html).toContain("&amp;page=1\">Download JSON, part 1 of 2</a>");
    expect(html).toContain("&amp;page=2\">Download JSON, part 2 of 2</a>");
  });

  it("400s without iri", async () => {
    expect((await SELF.fetch("https://proof.test/dashboard/activity.csv", { headers: ADMIN })).status).toBe(400);
  });
});
