import { useState, type FormEvent } from "react";
import { api, setToken, type Profile } from "./api";

const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];
export const ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"];
export const DIETS: { value: Profile["diet"]; label: string }[] = [
  { value: "veg", label: "Vegetarian" }, { value: "jain", label: "Jain" },
  { value: "eggetarian", label: "Eggetarian" }, { value: "nonveg", label: "Non-veg" },
];

export function ProfileFields({ value, onChange }: { value: Partial<Profile>; onChange: (p: Partial<Profile>) => void }) {
  const toggle = (a: string) => onChange({ ...value, allergens: value.allergens?.includes(a) ? value.allergens.filter((x) => x !== a) : [...(value.allergens ?? []), a] });
  return (
    <>
      <div className="row2">
        <label>City
          <select value={value.city} onChange={(e) => onChange({ ...value, city: e.target.value, address: "" })}>
            {CITIES.map((c) => <option key={c}>{c}</option>)}
          </select>
        </label>
        <label>Default budget (₹)
          <input type="number" min={50} step={50} value={value.budget ?? 500} onChange={(e) => onChange({ ...value, budget: Number(e.target.value) })} />
        </label>
      </div>
      <label>Delivery address
        <input placeholder="Leave empty to use a central address in your city" value={value.address ?? ""} onChange={(e) => onChange({ ...value, address: e.target.value })} />
      </label>
      <fieldset><legend>Diet</legend>
        <div className="chips">{DIETS.map((d) => (
          <button type="button" key={d.value} className={`chip ${value.diet === d.value ? "on" : ""}`} onClick={() => onChange({ ...value, diet: d.value })}>{d.label}</button>
        ))}</div>
      </fieldset>
      <fieldset><legend>Allergies</legend>
        <div className="chips">{ALLERGENS.map((a) => (
          <button type="button" key={a} className={`chip ${value.allergens?.includes(a) ? "on warn" : ""}`} onClick={() => toggle(a)}>{a.replace("_", " ")}</button>
        ))}</div>
      </fieldset>
    </>
  );
}

export function AuthScreen({ onAuthed }: { onAuthed: () => void }) {
  const [mode, setMode] = useState<"login" | "signup">("signup");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [profile, setProfile] = useState<Partial<Profile>>({ name: "", city: "Bengaluru", diet: "veg", allergens: [], budget: 500, address: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError("");
    try {
      const body = mode === "login" ? { email, password } : { email, password, ...profile, address: profile.address || undefined };
      const { token } = await api<{ token: string }>(`/auth/${mode}`, { body });
      setToken(token);
      onAuthed();
    } catch (err: any) { setError(err.message); } finally { setBusy(false); }
  }

  async function demo() {
    setBusy(true); setError("");
    try {
      const { token } = await api<{ token: string }>("/eval/token", { body: { diet: profile.diet, allergens: profile.allergens, city: profile.city, budget: profile.budget, name: "Guest" } });
      setToken(token);
      onAuthed();
    } catch (err: any) { setError(err.message); } finally { setBusy(false); }
  }

  return (
    <div className="auth">
      <div className="auth-card">
        <div className="brand big"><span className="logo">🧞</span> Twiggy <b>Genie</b></div>
        <p className="muted">Order food by just saying what you want. Genie respects your diet, allergies and budget, and never orders without your yes.</p>
        <div className="tabs">
          <button className={mode === "signup" ? "on" : ""} onClick={() => setMode("signup")}>Sign up</button>
          <button className={mode === "login" ? "on" : ""} onClick={() => setMode("login")}>Log in</button>
        </div>
        <form onSubmit={submit}>
          {mode === "signup" && <label>Name<input value={profile.name} onChange={(e) => setProfile({ ...profile, name: e.target.value })} /></label>}
          <label>Email<input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" /></label>
          <label>Password<input type="password" required minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete={mode === "login" ? "current-password" : "new-password"} /></label>
          {mode === "signup" && <ProfileFields value={profile} onChange={setProfile} />}
          {error && <div className="error">{error}</div>}
          <button className="primary" disabled={busy}>{mode === "signup" ? "Create account" : "Log in"}</button>
        </form>
        <div className="divider"><span>or</span></div>
        <button className="ghost wide" onClick={demo} disabled={busy}>Try as a guest{mode === "signup" ? " with this profile" : ""}</button>
      </div>
    </div>
  );
}
