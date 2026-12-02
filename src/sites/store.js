import { Buffer } from "node:buffer";
import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { createInitialState, validateState } from "../../public/core.js";
import { registrationFields } from "../account-fields.js";
import { loginWindow, maxLoginAttempts } from "../api.js";
import { HttpError } from "../http-error.js";

const hashPassword = promisify(scrypt);
const digest = value => createHash("sha256").update(value).digest("hex");
const createToken = bytes => randomBytes(bytes).toString("hex");
const asUser = row => row ? { id: row.id, account: row.username, email: row.email, legacy: Boolean(row.legacy) } : null;

// D1 limits each row to 2 MB. This also leaves space for row overhead when
// every code unit in a chunk encodes to three UTF-8 bytes.
const chunkLength = 512 * 1024;
function workspaceChunks(body) {
  const chunks = [];
  for (let start = 0; start < body.length;) {
    let end = Math.min(start + chunkLength, body.length);
    if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1])) end--;
    chunks.push(body.slice(start, end));
    start = end;
  }
  return chunks;
}

export class SitesWorkspaceStore {
  constructor(db, instanceId) {
    this.db = db;
    this.siteId = instanceId;
  }
  query(sql, ...bindings) { return this.db.prepare(sql).bind(...bindings); }
  instanceId() { return this.siteId; }
  async hasOwner() {
    return Boolean(await this.query("SELECT 1 FROM users LIMIT 1").first());
  }
  async legacyLoginHint() {
    return await this.query("SELECT username FROM users WHERE legacy = 1 AND username = 'admin' AND email IS NULL").first("username") ?? "";
  }
  async register(input, onlyFirst = false) {
    const { account, email, password } = registrationFields(input, onlyFirst);
    const salt = createToken(16);
    const hash = (await hashPassword(password, salt, 64)).toString("hex");
    try {
      const row = await this.query(
        `INSERT INTO users (username, email, salt, hash, created_at, legacy)
         SELECT ?, ?, ?, ?, ?, NOT EXISTS (SELECT 1 FROM users)
         WHERE ? = 0 OR NOT EXISTS (SELECT 1 FROM users)
         RETURNING id, username, email, legacy`,
        account, email, salt, hash, new Date().toISOString(), Number(onlyFirst)
      ).first();
      if (!row) throw new HttpError(409, "already_setup", "账号已创建，请直接登录。");
      return asUser(row);
    } catch (error) {
      if (String(error.message).includes("UNIQUE constraint failed")) {
        throw new HttpError(409, "account_exists", "账号或邮箱已被注册，请直接登录。");
      }
      throw error;
    }
  }
  setup(password) { return this.register({ account: "admin", password }, true); }
  async authenticateUser(identifier, password, method) {
    if (typeof password !== "string" || password.length > 128) return null;
    if (identifier !== undefined && (typeof identifier !== "string" || identifier.length > 254)) return null;
    const row = identifier === undefined
      ? await this.query("SELECT * FROM users WHERE legacy = 1").first()
      : await this.query(
        method === "email" ? "SELECT * FROM users WHERE email = ?" : "SELECT * FROM users WHERE username = ?",
        identifier.trim().toLowerCase()
      ).first();
    if (!row || !/^[a-f\d]{128}$/.test(row.hash)) return null;
    const actual = await hashPassword(password, row.salt, 64);
    return timingSafeEqual(actual, Buffer.from(row.hash, "hex")) ? asUser(row) : null;
  }
  async createSession(userId) {
    const token = createToken(32);
    const now = Date.now();
    await this.db.batch([
      this.query("DELETE FROM user_sessions WHERE expires_at <= ?", now),
      this.query("INSERT INTO user_sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)", digest(token), userId, now + 7 * 86400_000)
    ]);
    return token;
  }
  async sessionUser(token) {
    if (!/^[a-f\d]{64}$/.test(token)) return null;
    const row = await this.query(
      `SELECT u.id, u.username, u.email, u.legacy FROM user_sessions s
       JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?`,
      digest(token), Date.now()
    ).first();
    return asUser(row);
  }
  async logout(token) {
    if (token) await this.query("DELETE FROM user_sessions WHERE token_hash = ?", digest(token)).run();
  }
  async read(userId) {
    const { results: rows } = await this.query(
      `SELECT w.revision, COALESCE(w.updated_at, u.created_at) AS updated_at, p.body
       FROM users u LEFT JOIN workspaces w ON w.user_id = u.id
       LEFT JOIN workspace_parts p ON p.user_id = w.user_id
       WHERE u.id = ? ORDER BY p.position`,
      userId
    ).all();
    if (!rows.length) throw new HttpError(404, "workspace_not_found", "工作空间不存在。");
    return {
      state: rows[0].revision === null ? createInitialState() : JSON.parse(rows.map(row => row.body).join("")),
      revision: rows[0].revision ?? 0,
      updatedAt: rows[0].updated_at
    };
  }
  async save(state, baseRevision, userId) {
    if (!validateState(state) || !Number.isSafeInteger(baseRevision) || baseRevision < 0 || baseRevision === Number.MAX_SAFE_INTEGER) {
      throw new HttpError(400, "invalid_state", "工作空间格式或版本无效，已有数据未修改。");
    }
    const updatedAt = new Date().toISOString();
    const revision = baseRevision + 1;
    const writeId = createToken(16);
    const chunks = workspaceChunks(JSON.stringify(state));
    const update = baseRevision === 0
      ? this.query(
        `INSERT INTO workspaces (user_id, revision, updated_at, write_id) VALUES (?, ?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET revision = excluded.revision,
           updated_at = excluded.updated_at, write_id = excluded.write_id
         WHERE workspaces.revision = 0`,
        userId, revision, updatedAt, writeId
      )
      : this.query(
        "UPDATE workspaces SET revision = ?, updated_at = ?, write_id = ? WHERE user_id = ? AND revision = ?",
        revision, updatedAt, writeId, userId, baseRevision
      );
    // D1 batches commit together. A conflicting writer must not touch the
    // current snapshot's parts even though its conditional update is a no-op.
    const written = "EXISTS (SELECT 1 FROM workspaces WHERE user_id = ? AND write_id = ?)";
    const [result] = await this.db.batch([
      update,
      this.query(`DELETE FROM workspace_parts WHERE user_id = ? AND ${written}`, userId, userId, writeId),
      ...chunks.map((body, position) => this.query(
        `INSERT INTO workspace_parts (user_id, position, body) SELECT ?, ?, ? WHERE ${written}`,
        userId, position, body, userId, writeId
      ))
    ]);
    if (!result.meta.changes) {
      throw new HttpError(409, "revision_conflict", "其他页面有更新，当前修改已保留，请选择如何同步。", await this.read(userId));
    }
    return { revision, updatedAt };
  }
  async take(key) {
    const now = Date.now();
    const [, result] = await this.db.batch([
      this.query("DELETE FROM auth_attempts WHERE expires_at <= ?", now),
      this.query(
        `INSERT INTO auth_attempts (key, count, expires_at) VALUES (?, 1, ?)
         ON CONFLICT (key) DO UPDATE SET count = count + 1, expires_at = excluded.expires_at
         WHERE count < ? RETURNING count`,
        digest(key), now + loginWindow, maxLoginAttempts
      )
    ]);
    return result.results.length > 0;
  }
  async clear(key) {
    await this.query("DELETE FROM auth_attempts WHERE key = ?", digest(key)).run();
  }
}
