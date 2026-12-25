// SPDX-License-Identifier: MIT
import { env, SELF } from "cloudflare:test";
import { expect, it } from "vitest";
import { mintKey } from "../src/auth";
import { D1Storage } from "../src/storage/d1";
import { ADMIN } from "./helpers";

const count = async (sql: string) => (await env.DB.prepare(sql).first<{ n: number }>())!.n;

const forms = [
  {
    path: "/dashboard/settings",
    prepare: async () => ({ operatorName: "Changed operator", retentionDays: "90", trackingMode: "notice" }),
    changed: async () => (await new D1Storage(env.DB).getSettings()).operatorName === "Changed operator",
  },
  {
    path: "/dashboard/settings/retention",
    prepare: async () => {
      await env.DB.prepare(
        `INSERT INTO statements (id, raw, verb, timestamp, stored)
         VALUES ('expired', '{}', 'http://adlnet.gov/expapi/verbs/initialized',
                 '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z')`,
      ).run();
      return { confirm: "yes" };
    },
    changed: async () => await count("SELECT COUNT(*) AS n FROM statements WHERE id = 'expired'") === 0,
  },
  {
    path: "/dashboard/keys",
    prepare: async () => ({ label: "Form key" }),
    changed: async () => await count("SELECT COUNT(*) AS n FROM keys WHERE label = 'Form key'") === 1,
  },
  {
    path: "/dashboard/keys/revoke",
    prepare: async () => ({ id: (await mintKey(env.DB, "Revoke me")).id, confirm: "yes" }),
    changed: async () =>
      await count("SELECT COUNT(*) AS n FROM keys WHERE label = 'Revoke me' AND revoked_at IS NOT NULL") === 1,
  },
  {
    path: "/dashboard/learner/delete",
    prepare: async () => {
      await env.DB.prepare("INSERT INTO learners (id, identity) VALUES ('delete-me', 'delete-me')").run();
      return { id: "delete-me", iri: "https://example.org/a/any", confirm: "yes" };
    },
    changed: async () => await count("SELECT COUNT(*) AS n FROM learners WHERE id = 'delete-me'") === 0,
  },
];

it.each(forms)("refuses $path from another website and accepts it from Proof", async ({ path, prepare, changed }) => {
  const body = new URLSearchParams(await prepare()).toString();
  const submit = (origin: string) => SELF.fetch(`https://proof.test${path}`, {
    method: "POST",
    headers: { ...ADMIN, "Content-Type": "application/x-www-form-urlencoded", Origin: origin },
    body,
    redirect: "manual",
  });

  const refused = await submit("https://evil.example");
  expect(refused.status).toBe(403);
  expect(await refused.text()).toBe("Cross-origin form submission rejected");
  expect(await changed()).toBe(false);

  expect((await submit("https://proof.test")).status).toBeLessThan(400);
  expect(await changed()).toBe(true);
});
