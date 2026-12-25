// SPDX-License-Identifier: MIT
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { D1Storage } from "../src/storage/d1";
import { ingestStatements } from "../src/xapi/ingest";

const IRI = "https://example.org/act/upserts";

function send(input: { activity?: string; learner?: string; page?: string }) {
  return ingestStatements(new D1Storage(env.DB), {
    actor: { mbox: "mailto:upserts@example.org", ...(input.learner ? { name: input.learner } : {}) },
    verb: { id: "http://adlnet.gov/expapi/verbs/experienced" },
    object: { id: IRI, ...(input.activity ? { definition: { name: { en: input.activity } } } : {}) },
    ...(input.page ? { context: { extensions: { "https://praxity.io/xapi/ext/page": input.page } } } : {}),
  });
}

const stored = () => env.DB.prepare(
  `SELECT a.name AS activity, a.page_url AS page, l.display_name AS learner
   FROM activities a, learners l WHERE a.iri = ? AND l.identity = 'mailto:upserts@example.org'`,
).bind(IRI).first();

describe("D1Storage", () => {
  it("creates and finds keys", async () => {
    const s = new D1Storage(env.DB);
    await s.createKey("key-1", "hash-abc", "classroom");
    const found = await s.findKey("key-1");
    expect(found).toMatchObject({ id: "key-1", secretHash: "hash-abc", label: "classroom", kind: "ingest" });
    expect(await s.findKey("nope")).toBeNull();
  });

  it("keeps stored names and page addresses until a later statement gives new ones", async () => {
    const first = { activity: "Fractions Titel", learner: "Amara O.", page: "https://learn.example/old" };
    await send(first);
    expect(await stored()).toEqual(first);

    await send({});
    expect(await stored()).toEqual(first);

    const second = { activity: "Fractions Title", learner: "Amara Okafor", page: "https://learn.example/new" };
    await send(second);
    expect(await stored()).toEqual(second);
  });

  it("returns decoded step labels from named child activities", async () => {
    const s = new D1Storage(env.DB);
    const parent = "https://example.org/act/step-labels";
    await ingestStatements(s, [
      {
        actor: { account: { homePage: "https://proof.test", name: "step-label-a" } },
        verb: { id: "http://adlnet.gov/expapi/verbs/progressed" },
        object: { id: `${parent}/steps/q%3Aq2`, definition: { name: { en: "Question 2" } } },
        timestamp: "2026-07-05T10:00:00Z",
      },
      {
        actor: { account: { homePage: "https://proof.test", name: "step-label-a" } },
        verb: { id: "http://adlnet.gov/expapi/verbs/progressed" },
        object: { id: `${parent}/steps/wrap-up`, definition: { name: { en: "Wrap-up Summary" } } },
        timestamp: "2026-07-05T10:01:00Z",
      },
    ]);

    await env.DB.prepare("INSERT INTO activities (iri, name) VALUES (?, NULL)").bind(`${parent}/steps/nameless`).run();

    expect(await s.stepLabels(parent)).toEqual({
      "q:q2": "Question 2",
      "wrap-up": "Wrap-up Summary",
    });
  });
});
