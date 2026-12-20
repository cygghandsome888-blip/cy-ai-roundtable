// 迁移 journal 固定断言（零付费、内存 SQLite，不碰生产库）：
//   bun tests/check-migrations.mjs
// 覆盖：journal when 严格递增；空库全量迁移；每个断点续跑；
// 旧 journal（0002/0030 的 when 各小 1）建到 0002/0030 后切新
// journal 续跑不重复建表报错（0002/0030 DDL 已幂等）。
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const journal = JSON.parse(
  readFileSync(join(root, "drizzle/meta/_journal.json"), "utf8"),
);
const entries = journal.entries;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

for (let i = 1; i < entries.length; i += 1) {
  assert(
    entries[i].when > entries[i - 1].when,
    `journal when not strictly increasing at ${entries[i].tag}`,
  );
}

function migrationSql(entry) {
  return readFileSync(join(root, "drizzle", `${entry.tag}.sql`), "utf8");
}

function applyMigration(db, entry) {
  const statements = migrationSql(entry)
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
    .filter(Boolean);
  db.exec("BEGIN");
  try {
    for (const statement of statements) db.exec(statement);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw new Error(`migration ${entry.tag} failed: ${error.message}`);
  }
}

// Drizzle 续跑判定：只执行 when 大于库中最大 created_at 的迁移。
function resume(db, lastCreatedAt) {
  const applied = [];
  for (const entry of entries) {
    if (entry.when > lastCreatedAt) {
      applyMigration(db, entry);
      applied.push(entry.tag);
      lastCreatedAt = entry.when;
    }
  }
  return applied;
}

function integrityOk(db) {
  const row = db.query("PRAGMA integrity_check").get();
  return row && Object.values(row)[0] === "ok";
}

function tableColumns(db, table) {
  return db
    .query(`PRAGMA table_info(${table})`)
    .all()
    .map((row) => row.name);
}

// 空库全量。
{
  const db = new Database(":memory:");
  const applied = resume(db, 0);
  assert(applied.length === entries.length, "empty db should apply all");
  assert(integrityOk(db), "empty db integrity");
  for (const table of ["members", "messages", "member_session_context"]) {
    assert(tableColumns(db, table).length > 0, `${table} missing columns`);
  }
  db.close();
}

// 每个断点续跑：建到第 k 条，再按 when 续跑剩余。
for (let k = 0; k < entries.length; k += 1) {
  const db = new Database(":memory:");
  for (let i = 0; i <= k; i += 1) applyMigration(db, entries[i]);
  const applied = resume(db, entries[k].when);
  assert(
    applied.length === entries.length - k - 1,
    `breakpoint ${entries[k].tag} resume count`,
  );
  assert(integrityOk(db), `breakpoint ${entries[k].tag} integrity`);
  db.close();
}

// 旧 journal 快照：0002/0030 的 when 原与前一条相同（各小 1）。
// 停在旧版 0002 的库最大 created_at = 0001 的 when；切新 journal
// 后 0002（when+1）会被认为没跑过而重跑，DDL 幂等才不报错。
for (const tag of [
  "0002_roundtable_members_and_messages",
  "0030_member_session_context_ledger_shadow",
]) {
  const index = entries.findIndex((entry) => entry.tag === tag);
  assert(index > 0, `${tag} not in journal`);
  const db = new Database(":memory:");
  for (let i = 0; i <= index; i += 1) applyMigration(db, entries[i]);
  const oldLastCreatedAt = entries[index].when - 1;
  const applied = resume(db, oldLastCreatedAt);
  assert(applied[0] === tag, `${tag} should re-run first under new journal`);
  assert(
    applied.length === entries.length - index,
    `${tag} old-journal resume count`,
  );
  assert(integrityOk(db), `${tag} old-journal integrity`);
  for (const table of ["members", "messages", "member_session_context"]) {
    assert(tableColumns(db, table).length > 0, `${table} missing after ${tag}`);
  }
  db.close();
}

console.log(
  `check-migrations ok: ${entries.length} migrations, journal strictly increasing, breakpoints + old-journal resume pass`,
);
