import assert from "node:assert/strict";
import { scryptSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

test("Sites Worker registers, signs in, and isolates persistent workspaces", async t => {
  const root = new URL("../", import.meta.url);
  const { outputFiles: [bundle] } = await build({
    stdin: {
      contents: 'import { createSitesWorker } from "./src/sites/worker.js"; export default createSitesWorker({ assets: [], instanceId: "sites-test", version: "test", binding: "DB" });',
      resolveDir: fileURLToPath(root)
    },
    bundle: true, format: "esm", platform: "neutral", external: ["node:*"], write: false
  });
  const worker = new Miniflare({
    modules: true, script: bundle.text, compatibilityDate: "2026-07-30",
    compatibilityFlags: ["nodejs_compat"], d1Databases: { DB: "workbench-test" }, cf: false
  });
  t.after(() => worker.dispose());
  const db = await worker.getD1Database("DB");
  const migration = await readFile(new URL("src/sites/migrations/0000_workbench.sql", root), "utf8");
  await db.batch(migration.split("--> statement-breakpoint").map(sql => db.prepare(sql.trim())));

  const origin = "https://workbench.test";
  const password = "synthetic-password-for-sites";
  const request = (path, { method = "GET", body, cookie, source = origin, ip } = {}) => {
    const headers = new Headers({ Origin: source });
    if (cookie) headers.set("Cookie", cookie);
    if (ip) headers.set("CF-Connecting-IP", ip);
    if (body) headers.set("Content-Type", "application/json");
    return worker.dispatchFetch(origin + "/api/" + path, { method, headers, body: JSON.stringify(body) });
  };
  const post = (path, body, cookie) => request(path, { method: "POST", body, cookie });
  const session = response => {
    const value = response.headers.get("Set-Cookie");
    assert.match(value, /^wqs_session=[a-f0-9]{64}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=604800; Secure$/);
    return value.split(";")[0];
  };

  assert.equal((await (await request("status")).json()).setupRequired, true);
  assert.equal((await request("workspace")).status, 401);
  assert.equal((await request("register", { method: "POST", body: {}, source: "https://other.test" })).status, 403);

  const created = await post("register", { account: "first-user", email: "first@example.test", password });
  assert.equal(created.status, 201);
  const cookie = session(created);
  const { user } = await created.json();
  assert.equal(user.legacy, true);
  const stored = await db.prepare("SELECT salt, hash FROM users WHERE id = ?").bind(user.id).first();
  assert.equal(stored.hash, scryptSync(password, stored.salt, 64).toString("hex"));
  assert.equal((await post("register", { account: "FIRST-USER", email: "other@example.test", password })).status, 409);

  const snapshot = await (await request("workspace", { cookie })).json();
  assert.equal(snapshot.userId, user.id);
  assert.equal(snapshot.revision, 0);
  const save = body => request("workspace", { method: "PUT", cookie, body });
  assert.equal((await save({ ...snapshot, userId: user.id + 1, baseRevision: 0 })).status, 401);
  assert.equal((await save({ ...snapshot, baseRevision: 0 })).status, 200);
  assert.equal((await save({ ...snapshot, baseRevision: 0 })).status, 409);

  const loggedOut = await post("logout", {}, cookie);
  assert.match(loggedOut.headers.get("Set-Cookie"), /Max-Age=0/);
  assert.equal((await request("workspace", { cookie })).status, 401);
  const wrong = await post("login", { method: "account", account: "first-user", password: "incorrect" });
  assert.equal(wrong.status, 401);
  assert.equal((await wrong.json()).error, "invalid_credentials");
  const signedIn = await post("login", { method: "account", account: "FIRST-USER", password });
  assert.equal(signedIn.status, 200);
  assert.equal((await (await request("workspace", { cookie: session(signedIn) })).json()).revision, 1);
  const byEmail = await post("login", { method: "email", email: "FIRST@EXAMPLE.TEST", password });
  assert.equal(byEmail.status, 200);
  assert.equal((await byEmail.json()).user.id, user.id);

  const other = await post("register", { account: "second-user", email: "second@exämple.test", password });
  assert.equal(other.status, 201);
  const theirWorkspace = await (await request("workspace", { cookie: session(other) })).json();
  assert.notEqual(theirWorkspace.userId, user.id);
  assert.equal(theirWorkspace.revision, 0);
  const normalizedEmail = await post("login", { method: "email", email: "SECOND@EXÄMPLE.TEST", password });
  assert.equal(normalizedEmail.status, 200);
  assert.equal((await normalizedEmail.json()).user.id, theirWorkspace.userId);
});
