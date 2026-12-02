import { HttpError } from "./http-error.js";

export function registrationFields(input, allowEmptyEmail = false) {
  const account = typeof input.account === "string" ? input.account.trim() : "";
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  const { password } = input;
  if (!/^[a-zA-Z0-9_-]{3,32}$/.test(account)) {
    throw new HttpError(400, "invalid_account", "账号需为 3–32 位字母、数字、下划线或短横线。");
  }
  if ((!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) && !(allowEmptyEmail && !email)) {
    throw new HttpError(400, "invalid_email", "请输入有效的邮箱地址。");
  }
  if (typeof password !== "string" || password.length < 10 || password.length > 128) {
    throw new HttpError(400, "invalid_password", "密码需要 10–128 个字符。");
  }
  return { account, email: email || null, password };
}
