import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { strict as assert } from "node:assert";
export async function compareContract(db, path) {
  const raw = readFileSync(path);
  assert.equal(
    createHash("sha256").update(raw).digest("hex"),
    "a77ea421070923a73d12dd8bfaef19e635084bbfbc188b4545366885864b1457"
  );
  const spec = JSON.parse(raw);
  const tables = [...new Set(spec.columns.map((c) => c.t))];
  const actual = {
    columns:
      await db`select table_name t,column_name c,data_type typ,is_nullable n,column_default d from information_schema.columns where table_schema='public' and table_name in ${db(
        tables
      )}`,
    policies:
      await db`select * from pg_policies where schemaname='public' and tablename in ${db(
        tables
      )}`,
    constraints:
      await db`select relname t,pg_get_constraintdef(x.oid) def from pg_constraint x join pg_class y on y.oid=x.conrelid where y.relnamespace='public'::regnamespace and y.relname in ${db(
        tables
      )}`,
    grants:
      await db`select table_name t,grantee r,privilege_type p from information_schema.role_table_grants where table_schema='public' and table_name in ${db(
        tables
      )} and grantee in ('anon','authenticated','service_role')`,
  };
  for (const [k, rows] of Object.entries(actual)) {
    const order = (xs) =>
      Array.from(xs, (x) => JSON.stringify(x, Object.keys(x).sort())).sort();
    assert.deepEqual(order(rows), order(spec[k]), k + " mismatch");
    console.log(k, rows.length, "match");
  }
  const [triggers] =
    await db`select count(*)::int n from pg_trigger where tgrelid in ('posts'::regclass,'post_tags'::regclass,'post_authors'::regclass) and not tgisinternal`;
  assert.equal(triggers.n, 0);
}
