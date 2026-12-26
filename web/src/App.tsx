import { useCallback, useEffect, useRef, useState } from "react";
import { api, getToken, setToken, streamChat, type Cart, type GenieEvent, type Order, type Profile } from "./api";
import { AuthScreen, DIETS, ProfileFields } from "./Auth";
import { Markdown } from "./Markdown";
import { useVoice } from "./voice";

interface TraceItem { id: string; name: string; args: Record<string, unknown>; summary?: string; ok?: boolean; guard?: string }
interface Msg { role: "user" | "assistant" | "system"; text: string; trace?: TraceItem[]; stats?: string; decision?: string }

const CONVO_KEY = "twiggy.conversation";
const safeGet = (k: string) => { try { return localStorage.getItem(k) ?? undefined; } catch { return undefined; } };
const safeSet = (k: string, v: string | null) => { try { v ? localStorage.setItem(k, v) : localStorage.removeItem(k); } catch { /* ignore */ } };

const STATUS_LABEL: Record<string, string> = {
  PLACED: "Placed", ACCEPTED: "Accepted", PREPARING: "Preparing", OUT_FOR_DELIVERY: "Out for delivery", DELIVERED: "Delivered", CANCELLED: "Cancelled",
};
const STEPS = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];

function suggestions(p: Profile): string[] {
  const h = new Date().getHours();
  const meal = h < 11 ? "breakfast" : h < 16 ? "lunch" : h < 19 ? "snack" : "dinner";
  const diet = p.diet === "nonveg" ? "" : p.diet === "jain" ? "jain " : "veg ";
  return [
    `Something spicy under ₹300 that arrives in 30 minutes`,
    `A light ${diet}${meal} for two`,
    `Show me ${diet}desserts under ₹150`,
    `Mera usual order kar do`,
  ];
}

export function App() {
  const [authed, setAuthed] = useState(!!getToken());
  const [profile, setProfile] = useState<Profile | null>(null);

  useEffect(() => {
    if (!authed) return;
    api<Profile>("/me").then(setProfile).catch(() => { setToken(null); setAuthed(false); });
  }, [authed]);

  if (!authed) return <AuthScreen onAuthed={() => setAuthed(true)} />;
  if (!profile) return <div className="loading">Loading…</div>;
  return <Main profile={profile} onProfile={setProfile} onLogout={async () => {
    await api("/auth/logout", { method: "POST" }).catch(() => {});
    setToken(null); safeSet(CONVO_KEY, null); setAuthed(false); setProfile(null);
  }} />;
}

function Main({ profile, onProfile, onLogout }: { profile: Profile; onProfile: (p: Profile) => void; onLogout: () => void }) {
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [cart, setCart] = useState<Cart | null>(null);
  const [orders, setOrders] = useState<Order[]>([]);
  const [conversationId, setConversationId] = useState<string | undefined>(safeGet(CONVO_KEY));
  const [showProfile, setShowProfile] = useState(false);
  const [speakReplies, setSpeakReplies] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const voice = useVoice((text) => setInput(text));

  const refreshCart = useCallback(() => api<Cart>("/cart").then(setCart).catch(() => {}), []);
  const refreshOrders = useCallback(() => api<{ orders: Order[] }>("/orders").then((r) => setOrders(r.orders)).catch(() => {}), []);

  useEffect(() => { refreshCart(); refreshOrders(); }, [refreshCart, refreshOrders]);

  // Restore an existing conversation transcript.
  useEffect(() => {
    if (!conversationId) return;
    api<{ messages: { role: "user" | "assistant"; content: string }[] }>(`/chat/${conversationId}`)
      .then((r) => setMessages(r.messages.map((m) => ({ role: m.role, text: m.content }))))
      .catch(() => { setConversationId(undefined); safeSet(CONVO_KEY, null); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // G3: live order status pushed over SSE, surfaced in the chat and the orders panel.
  useEffect(() => {
    const es = new EventSource(`/api/orders/stream?token=${encodeURIComponent(getToken() ?? "")}`);
    es.addEventListener("order", (ev) => {
      const e = JSON.parse((ev as MessageEvent).data) as { order_id: string; status: string };
      refreshOrders();
      if (e.status !== "PLACED") setMessages((m) => [...m, { role: "system", text: `📦 Order ${e.order_id.slice(-6)} is now **${STATUS_LABEL[e.status] ?? e.status}**` }]);
    });
    return () => es.close();
  }, [refreshOrders]);

  useEffect(() => { listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: "smooth" }); }, [messages]);

  async function send(text: string) {
    const message = text.trim();
    if (!message || busy) return;
    setInput("");
    setBusy(true);
    setMessages((m) => [...m, { role: "user", text: message }, { role: "assistant", text: "", trace: [] }]);
    const patch = (fn: (a: Msg) => Msg) => setMessages((m) => { const c = [...m]; c[c.length - 1] = fn(c[c.length - 1]); return c; });
    let finalText = "";
    try {
      await streamChat({ message, conversation_id: conversationId }, (e: GenieEvent) => {
        switch (e.type) {
          case "meta": setConversationId(e.conversation_id); safeSet(CONVO_KEY, e.conversation_id); patch((a) => ({ ...a, decision: e.decision })); break;
          case "text": finalText += e.delta; patch((a) => ({ ...a, text: a.text + e.delta })); break;
          case "tool_call": patch((a) => ({ ...a, text: a.text && !a.text.endsWith("\n\n") ? a.text + "\n\n" : a.text, trace: [...(a.trace ?? []), { id: e.id, name: e.name, args: e.args }] })); break;
          case "tool_result": patch((a) => ({ ...a, trace: a.trace?.map((t) => (t.id === e.id ? { ...t, summary: e.summary, ok: e.ok } : t)) })); break;
          case "guard": patch((a) => ({ ...a, trace: a.trace?.map((t) => (t.id === e.id ? { ...t, guard: e.message, ok: false } : t)) })); break;
          case "cart": setCart(e.cart); break;
          case "preview": refreshCart(); break;
          case "order": refreshCart(); refreshOrders(); break;
          case "done": patch((a) => ({ ...a, stats: `${e.tool_calls} tool calls · ${(e.latency_ms / 1000).toFixed(1)}s · ${e.usage.prompt_tokens + e.usage.completion_tokens} tokens` })); break;
          case "error": patch((a) => ({ ...a, text: `${a.text}\n\n⚠️ ${e.message}` })); break;
        }
      });
      if (speakReplies && finalText) voice.speak(finalText);
    } catch (err: any) {
      patch((a) => ({ ...a, text: `⚠️ ${err.message}` }));
    } finally {
      setBusy(false);
    }
  }

  function newChat() { setConversationId(undefined); safeSet(CONVO_KEY, null); setMessages([]); }

  return (
    <div className="app">
      <header>
        <div className="brand"><span className="logo">🧞</span> Twiggy <b>Genie</b></div>
        <button className="profile-chip" onClick={() => setShowProfile(true)} title="Edit profile">
          <span>{profile.name || "You"} · {profile.city}</span>
          <span className="tag">{DIETS.find((d) => d.value === profile.diet)?.label}</span>
          {profile.allergens.map((a) => <span key={a} className="tag warn">no {a.replace("_", " ")}</span>)}
          <span className="tag">₹{profile.budget}</span>
        </button>
        <div className="spacer" />
        <button className="ghost" onClick={newChat}>New chat</button>
        <button className="ghost" onClick={onLogout}>Log out</button>
      </header>

      <main>
        <section className="chat">
          <div className="messages" ref={listRef}>
            {messages.length === 0 && (
              <div className="empty">
                <h2>What are you craving?</h2>
                <p className="muted">Try one of these, or say it your way. English and Hinglish both work.</p>
                <div className="suggest">{suggestions(profile).map((s) => <button key={s} onClick={() => send(s)}>{s}</button>)}</div>
              </div>
            )}
            {messages.map((m, i) => <Message key={i} m={m} streaming={busy && i === messages.length - 1} />)}
          </div>
          <form className="composer" onSubmit={(e) => { e.preventDefault(); send(input); }}>
            {voice.supported && (
              <button type="button" className={`icon ${voice.listening ? "rec" : ""}`} onClick={voice.listening ? voice.stop : voice.start} title="Speak (en-IN)" aria-label="Voice input">🎙️</button>
            )}
            <input value={input} onChange={(e) => setInput(e.target.value)} placeholder={busy ? "Genie is working…" : "e.g. order something spicy under ₹300, no peanuts"} disabled={busy} autoFocus />
            <button type="button" className={`icon ${speakReplies ? "on" : ""}`} onClick={() => setSpeakReplies((s) => !s)} title="Read replies aloud" aria-label="Toggle spoken replies">🔊</button>
            <button className="primary" disabled={busy || !input.trim()}>Send</button>
          </form>
        </section>

        <aside>
          <CartPanel cart={cart} onAsk={(t) => send(t)} busy={busy} />
          <OrdersPanel orders={orders} onAsk={(t) => send(t)} busy={busy} />
        </aside>
      </main>

      {showProfile && <ProfileModal profile={profile} onClose={() => setShowProfile(false)} onSaved={(p) => { onProfile(p); setShowProfile(false); refreshCart(); }} />}
    </div>
  );
}

function Message({ m, streaming }: { m: Msg; streaming: boolean }) {
  const [open, setOpen] = useState(true);
  if (m.role === "system") return <div className="msg system"><Markdown text={m.text} /></div>;
  return (
    <div className={`msg ${m.role}`}>
      {m.role === "assistant" && m.trace && m.trace.length > 0 && (
        <div className="trace">
          <button className="trace-head" onClick={() => setOpen((o) => !o)}>
            {open ? "▾" : "▸"} {m.trace.length} tool call{m.trace.length > 1 ? "s" : ""}{m.decision === "clarify" ? " · clarifying" : ""}
          </button>
          {open && m.trace.map((t) => (
            <div key={t.id} className={`tool ${t.ok === false ? "bad" : t.ok ? "good" : "pending"}`}>
              <div><code>{t.name}</code> <span className="args">{fmtArgs(t.args)}</span></div>
              {t.summary && <div className="sum">→ {t.summary}</div>}
              {t.guard && <div className="guard">🛡️ {t.guard}</div>}
            </div>
          ))}
        </div>
      )}
      {m.text ? <Markdown text={m.text} /> : streaming ? <div className="typing"><span /><span /><span /></div> : null}
      {m.stats && <div className="stats">{m.stats}</div>}
    </div>
  );
}

function fmtArgs(a: Record<string, unknown>) {
  const s = Object.entries(a ?? {}).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(" ");
  return s.length > 140 ? s.slice(0, 140) + "…" : s;
}

function CartPanel({ cart, onAsk, busy }: { cart: Cart | null; onAsk: (t: string) => void; busy: boolean }) {
  return (
    <div className="panel">
      <h3>Cart</h3>
      {!cart || cart.item_count === 0 ? <p className="muted">Empty. Ask Genie for something tasty.</p> : (
        <>
          <div className="rest">{cart.restaurant?.name} <span className="muted">· {cart.restaurant?.cuisine} · ★ {cart.restaurant?.rating}</span></div>
          <ul className="items">
            {cart.items.map((i) => (
              <li key={i.dish_id}>
                <span className={`dot ${i.veg_type}`} title={i.veg_type} />
                <span className="name">{i.quantity}× {i.name}</span>
                <span className="price">₹{i.line_total}</span>
              </li>
            ))}
          </ul>
          <div className="total"><span>Total</span><b>₹{cart.total}</b></div>
          {cart.eta_minutes && <div className="muted small">Arrives in ~{cart.eta_minutes} min</div>}
          {cart.warnings.map((w) => <div key={w} className="warnbox">{w}</div>)}
          <button className="primary wide" disabled={busy} onClick={() => onAsk("Show me the order preview")}>Review order</button>
        </>
      )}
    </div>
  );
}

function OrdersPanel({ orders, onAsk, busy }: { orders: Order[]; onAsk: (t: string) => void; busy: boolean }) {
  if (!orders.length) return null;
  return (
    <div className="panel">
      <h3>Orders <span className="live">● live</span></h3>
      {orders.slice(0, 4).map((o) => {
        const idx = STEPS.indexOf(o.status);
        return (
          <div key={o.order_id} className="order">
            <div className="order-head"><b>{o.restaurant.name}</b><span className={`status ${o.status}`}>{STATUS_LABEL[o.status]}</span></div>
            <div className="muted small">{o.items.map((i) => `${i.quantity}× ${i.name}`).join(", ")} · ₹{o.total}</div>
            {o.status !== "CANCELLED" && <div className="progress">{STEPS.map((s, i) => <span key={s} className={i <= idx ? "done" : ""} title={STATUS_LABEL[s]} />)}</div>}
            {(o.status === "PLACED" || o.status === "ACCEPTED") && <button className="link" disabled={busy} onClick={() => onAsk(`Cancel order ${o.order_id}`)}>Cancel</button>}
          </div>
        );
      })}
    </div>
  );
}

function ProfileModal({ profile, onClose, onSaved }: { profile: Profile; onClose: () => void; onSaved: (p: Profile) => void }) {
  const [p, setP] = useState<Partial<Profile>>(profile);
  const [err, setErr] = useState("");
  async function save() {
    try {
      onSaved(await api<Profile>("/me", { method: "PATCH", body: { name: p.name, diet: p.diet, allergens: p.allergens, budget: p.budget, city: p.city, ...(p.address ? { address: p.address } : {}) } }));
    } catch (e: any) { setErr(e.message); }
  }
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>Your profile</h3>
        <label>Name<input value={p.name ?? ""} onChange={(e) => setP({ ...p, name: e.target.value })} /></label>
        <ProfileFields value={p} onChange={setP} />
        {err && <div className="error">{err}</div>}
        <div className="row-end"><button className="ghost" onClick={onClose}>Cancel</button><button className="primary" onClick={save}>Save</button></div>
      </div>
    </div>
  );
}
