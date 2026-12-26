import { randomBytes, scrypt as scryptCb, timingSafeEqual, createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { z } from "zod";
import { db } from "../db/index.js";
import { AppError } from "../errors.js";
import { CITY_CENTERS, CITIES, normalizeCity } from "../commerce/geo.js";
import { DIETS, normalizeAllergens, type Diet } from "../commerce/guardrails.js";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, keylen: number) => Promise<Buffer>;

export interface User {
  id: string;
  email: string;
  name: string;
  diet: Diet;
  allergens: string[];
  budget: number;
  city: string;
  address: string;
  lat: number;
  lng: number;
  is_eval: boolean;
}

const USER_COLS = "id,email,name,diet,allergens,budget,city,address,lat,lng,is_eval";

export const ProfileInput = z.object({
  name: z.string().max(80).optional(),
  diet: z.enum(DIETS).optional(),
  allergens: z.array(z.string().max(40)).max(20).optional(),
  budget: z.number().int().min(50).max(100000).optional(),
  city: z.string().optional(),
  address: z.string().max(300).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});
export type ProfileInput = z.infer<typeof ProfileInput>;

function resolveProfile(p: ProfileInput, current?: User) {
  const city = p.city !== undefined ? normalizeCity(p.city) : current?.city ?? "Bengaluru";
  if (!city) throw new AppError("VALIDATION", `We deliver in ${CITIES.join(", ")} only.`);
  const center = CITY_CENTERS[city];
  const cityChanged = current && city !== current.city;
  return {
    name: p.name ?? current?.name ?? "",
    diet: p.diet ?? current?.diet ?? "nonveg",
    allergens: p.allergens ? normalizeAllergens(p.allergens) : current?.allergens ?? [],
    budget: p.budget ?? current?.budget ?? 500,
    city,
    address: p.address ?? (cityChanged || !current ? center.address : current.address),
    lat: p.lat ?? (cityChanged || !current ? center.lat : current.lat),
    lng: p.lng ?? (cityChanged || !current ? center.lng : current.lng),
  };
}

async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(pw, salt, 64);
  return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
}

async function verifyPassword(pw: string, stored: string | null): Promise<boolean> {
  if (!stored) return false;
  const [scheme, saltHex, keyHex] = stored.split("$");
  if (scheme !== "scrypt") return false;
  const key = await scrypt(pw, Buffer.from(saltHex, "hex"), 64);
  const expected = Buffer.from(keyHex, "hex");
  return key.length === expected.length && timingSafeEqual(key, expected);
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export async function issueToken(userId: string, ttlDays = 30): Promise<string> {
  const token = `twg_${randomBytes(32).toString("base64url")}`;
  await db().query(
    `INSERT INTO auth_tokens (token_hash,user_id,expires_at) VALUES ($1,$2, now() + ($3 || ' days')::interval)`,
    [sha256(token), userId, String(ttlDays)],
  );
  return token;
}

export async function userFromToken(token: string | undefined): Promise<User | null> {
  if (!token) return null;
  const rows = await db().query<User>(
    `SELECT ${USER_COLS.split(",").map((c) => "u." + c).join(",")}
       FROM auth_tokens t JOIN users u ON u.id = t.user_id
      WHERE t.token_hash = $1 AND t.expires_at > now()`,
    [sha256(token)],
  );
  return rows[0] ?? null;
}

export async function revokeToken(token: string) {
  await db().query("DELETE FROM auth_tokens WHERE token_hash = $1", [sha256(token)]);
}

async function insertUser(email: string, passwordHash: string | null, profile: ReturnType<typeof resolveProfile>, isEval: boolean): Promise<User> {
  const id = `usr_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const rows = await db().query<User>(
    `INSERT INTO users (id,email,password_hash,name,diet,allergens,budget,city,address,lat,lng,is_eval)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING ${USER_COLS}`,
    [id, email, passwordHash, profile.name, profile.diet, profile.allergens, profile.budget, profile.city,
     profile.address, profile.lat, profile.lng, isEval],
  );
  return rows[0];
}

export const SignupInput = ProfileInput.extend({
  email: z.string().email().max(200),
  password: z.string().min(8).max(200),
});

export async function signup(input: z.infer<typeof SignupInput>) {
  const email = input.email.toLowerCase();
  const exists = await db().query("SELECT 1 FROM users WHERE email = $1", [email]);
  if (exists.length) throw new AppError("CONFLICT", "An account with this email already exists.");
  const user = await insertUser(email, await hashPassword(input.password), resolveProfile(input), false);
  return { user, token: await issueToken(user.id) };
}

export async function login(emailRaw: string, password: string) {
  const email = emailRaw.toLowerCase();
  const rows = await db().query<User & { password_hash: string | null }>(
    `SELECT ${USER_COLS},password_hash FROM users WHERE email = $1`, [email],
  );
  const row = rows[0];
  // Always run the hash, so timing doesn't reveal whether the email exists.
  const ok = await verifyPassword(password, row?.password_hash ?? "scrypt$00$00");
  if (!row || !ok) throw new AppError("UNAUTHORIZED", "Wrong email or password.");
  const { password_hash: _ignored, ...user } = row;
  return { user: user as User, token: await issueToken(user.id) };
}

/** POST /api/eval/token: fresh isolated user with the given profile; token is valid as MCP bearer. */
export const EvalProfileInput = z.object({
  diet: z.enum(DIETS).default("nonveg"),
  allergens: z.array(z.string()).default([]),
  city: z.string().default("Bengaluru"),
  budget: z.number().int().positive().default(500),
  address: z.string().optional(),
  name: z.string().optional(),
});

export async function createEvalUser(input: z.infer<typeof EvalProfileInput>) {
  const profile = resolveProfile({ ...input, name: input.name ?? "Eval User" });
  const email = `eval+${randomUUID()}@eval.twiggy.local`;
  const user = await insertUser(email, null, profile, true);
  return { user, token: await issueToken(user.id, 14) };
}

export async function updateProfile(user: User, patch: ProfileInput): Promise<User> {
  const p = resolveProfile(patch, user);
  const rows = await db().query<User>(
    `UPDATE users SET name=$2,diet=$3,allergens=$4,budget=$5,city=$6,address=$7,lat=$8,lng=$9
      WHERE id=$1 RETURNING ${USER_COLS}`,
    [user.id, p.name, p.diet, p.allergens, p.budget, p.city, p.address, p.lat, p.lng],
  );
  return rows[0];
}

export function publicProfile(u: User) {
  return { id: u.id, email: u.is_eval ? undefined : u.email, name: u.name, diet: u.diet, allergens: u.allergens,
    budget: u.budget, city: u.city, address: u.address };
}
