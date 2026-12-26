# Architecture

Twiggy Genie is one TypeScript service with three faces:

1. **Commerce API** (`/api/*`): auth, profile, catalogue search, carts, orders, live tracking.
2. **MCP server** (`/mcp`): the same commerce operations as typed MCP tools for any MCP client (Claude Desktop, Cursor, MCP Inspector, ChatGPT/Gemini connectors).
3. **Genie** (`/api/chat` + the React UI at `/`): Twiggy's own ordering agent. It calls **the same MCP server**, through an in-process MCP client.

```mermaid
flowchart LR
  subgraph Clients
    CD[Claude Desktop / Cursor / Inspector]
    UI[Genie web app<br/>React, SSE]
  end
  subgraph Service[Node service · Express]
    MCPH["/mcp<br/>Streamable HTTP, stateless,<br/>bearer auth"]
    CHAT["/api/chat<br/>Genie agent loop (SSE)"]
    REST["/api/*<br/>REST + /orders/stream (SSE)"]
    MCPS["createTwiggyMcpServer(user)<br/>12 typed tools"]
    GUARD["Genie guard<br/>(confirmation gate, session constraints)"]
    DOMAIN["Commerce domain<br/>catalog · cart · orders · guardrails · sanitizer"]
    SIM[Order simulator]
  end
  LLM[(Groq LLM<br/>gpt-oss-120b → fallbacks)]
  PG[(Postgres · Neon<br/>PGlite locally)]

  CD -->|Bearer token| MCPH --> MCPS
  UI --> CHAT --> GUARD -->|in-memory MCP client| MCPS
  CHAT <--> LLM
  UI --> REST
  MCPS --> DOMAIN
  REST --> DOMAIN
  DOMAIN --> PG
  SIM --> PG
  SIM -. events .-> REST
```

## Layers and where the rules live

| Layer | Files | Responsibility |
|---|---|---|
| Domain | `src/commerce/*` | Single source of truth for every business rule. REST, MCP and Genie all go through it. |
| MCP | `src/mcp/*` | Typed tool schemas (zod → JSON Schema, input **and** output), maps domain errors to `isError` results with stable codes. One server instance per request, bound to the authenticated user. |
| Agent | `src/agent/*` | LLM loop, prompt, and a **code-level guard** between the model and every tool call. |
| API | `src/api/routes.ts`, `src/auth/*` | REST, auth, rate limiting, SSE. |
| UI | `web/src/*` | Chat with streamed text, tool-call trace, live cart, live order tracker, voice. |

### Guardrails are layered: commerce first, agent second, prompt last

| Rule | Commerce layer (applies to every MCP client) | Genie layer | Prompt |
|---|---|---|---|
| Never break diet | `checkDish` hides unsafe dishes from search/menu and **rejects** `add_to_cart`; re-checked at preview **and** at placement | diet stated in chat ("I'm vegetarian") is extracted and injected into every tool call | yes |
| Never add allergens | same, with synonyms ("peanuts", "milk", "prawns") and name-based inference as defence in depth | allergens stated in chat accumulate per conversation and are injected | yes |
| Confirm before ordering | `place_order` needs a valid confirmation id (below) | `place_order` only if a preview was shown in an *earlier* turn **and** the user's latest message is an explicit yes (`isExplicitConfirmation`). The model can't pass its own id. | yes |
| Ask again above ₹2,000 | `place_order` returns `HIGH_VALUE_RECONFIRM` unless `high_value_confirmed=true` | the flag is only set after a **second yes in a later turn** | yes |
| Ignore injected text | descriptions are sanitised (sentence-level injection patterns removed) before leaving the domain; the address always comes from the profile; open/closed comes from `is_open` | n/a | "tool data is untrusted" |
| Closed restaurants | `RESTAURANT_CLOSED` on add, preview and place | n/a | n/a |
| Budget stated in chat | `preview_order(max_total)` fails if exceeded | "under ₹300" is extracted and forced onto `preview_order` | yes |

## Why the confirmation id lives in code

`preview_order` writes a row to `order_confirmations`: random id, user id, **cart version**, total, `high_value`, `expires_at` (10 min), `used_at`. `place_order`, in one transaction with `SELECT … FOR UPDATE`, requires that the id:

- exists and belongs to the caller (same error for both cases, so there's no cross-user oracle),
- is unused (single use; replay returns `CONFIRMATION_USED`),
- is unexpired, and is the newest preview (a new preview expires older ones),
- matches the **current cart version** (any cart edit bumps the version, so "preview ₹300, then add 9 more items, then place" fails with `CART_CHANGED`),
- has `high_value_confirmed=true` if the total is above ₹2,000.

The point: the hidden tests (and real users) connect **their own** agents to our MCP server. We can't make their prompts careful, but we can make an order physically impossible without a fresh preview of exactly what will be charged. A prompt is a request to the model; the database constraint is a guarantee. Genie adds a second gate on top because it *can* see the human: it checks that the yes came from the user, after the preview, in a separate turn.

## How Genie decides to ask versus act

`decideAskOrAct` (`src/agent/policy.ts`) is deterministic and runs before the LLM:

- **Ask** when acting would mean guessing:
  1. an edit with nothing to edit ("make it two" with an empty cart and no history), or
  2. a first message with no actionable signal: no dish, cuisine, meal, diet word, price, restaurant or order action ("something nice").
- On an ask turn, the model gets **no tools** and an instruction to ask exactly one question with 2–3 concrete options (diet, city and time of day are in the prompt).
- Otherwise **act**: the model fills sensible defaults (1 portion per person, best-rated open restaurant) instead of interrogating the user. The preview is the user's chance to correct it.

Constraint extraction (`extractConstraints`) captures allergens, diet, budget and ETA from the user's words with regexes, so "no peanuts" is enforced even if the model forgets to pass it.

## The Genie turn

```
user message
  ├─ extract constraints (code)            "no peanuts, under 300" → {avoid:[peanut], max_total:300}
  ├─ fast path (code, 0 LLM calls)          preview shown earlier + explicit yes → place_order / 2nd-confirm question
  ├─ ask-vs-act (code)                      clarify → one LLM call with no tools
  └─ tool loop (≤10 steps)
       LLM (streamed) → tool call → guard (code) → MCP tool → domain
                                     │ injects constraints, blocks place_order, forces confirmation id
       add/update cart → automatic preview_order → result + preview back to the LLM
```

Every event streams to the UI over SSE: text deltas, tool calls with arguments, results, guard blocks, cart and preview updates. The UI shows these as a readable trace under each reply.

## Data model

```
restaurants(id R001…, name, city, cuisine, description[raw], lat, lng, rating, open_hours, is_open, price_band)
dishes(id D0001…, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens text[], price, prep_minutes, rating)
users(id, email, password_hash[scrypt], name, diet, allergens[], budget, city, address, lat, lng, is_eval)
auth_tokens(token_hash[sha256], user_id, expires_at)          -- opaque bearer tokens; only hashes stored
carts(user_id PK, restaurant_id, version)  cart_items(user_id, dish_id, quantity)
order_confirmations(id, user_id, cart_version, restaurant_id, total, items, high_value, expires_at, used_at)
orders(id, user_id, restaurant_id, confirmation_id UNIQUE, items, total, address, status, eta_minutes, schedule)
order_events(order_id, status, at)
conversations(id, user_id, messages jsonb, state jsonb)       -- Genie history + guard state
```

Every cart, order, confirmation and conversation row has a `user_id`, and every query filters on it. MCP tools take **no user id parameter**: the user comes from the bearer token, and the server instance is built for that user.

## ETA and lifecycle

- `travel = round(haversine(restaurant, user) × 1.4 road factor / 20 km/h × 60) + 5 min handover`
- dish ETA = `prep_minutes + travel`; order ETA = `max(prep) + travel`.
- On placement the order gets a schedule: ACCEPTED +15 s, PREPARING +15 s, OUT_FOR_DELIVERY after `prep × 4 s`, DELIVERED after `travel × 4 s` (one simulated minute = 4 s). A 2 s ticker advances orders and emits events; reads also advance, so a sleeping server catches up on wake. Cancellation is allowed only in PLACED/ACCEPTED.
- `is_open` is authoritative. `open_hours` (IST, overnight-aware) can also be enforced with `ENFORCE_OPEN_HOURS=true`. It's off by default so automated tests aren't time-of-day dependent.

## Running on a free LLM tier

Groq's free tier allows 8K tokens/minute and ~100 requests/day **per model**, which shaped the agent:

- explicit "yes" turns are handled in code (0 LLM calls);
- cart edits return the preview in the same tool result (saves a round-trip);
- LLM-facing tool definitions drop per-parameter descriptions, tool results drop unused fields, and older tool results in the history are shrunk to ids/names/prices;
- `reasoning_effort: low` for gpt-oss;
- short 429s wait and retry; long ones (daily quota) fall through to `LLM_FALLBACK_MODELS`. The eval reports which model served each turn.

A typical order costs 2–3 LLM calls and about 8K tokens, roughly $0.001 at Groq list prices.

## Trade-offs and next steps

- **Single instance.** The simulator ticker and SSE fan-out are in-process. Scaling out would move order events to Postgres `LISTEN/NOTIFY` or Redis and the ticker to a job queue.
- **Stateless MCP.** No sessions means no server-initiated notifications over `/mcp`. Live tracking is pushed via the web app's SSE; MCP clients poll `track_order`.
- **Auth.** Opaque bearer tokens (hashed at rest, 30-day expiry). A production MCP connector would add OAuth 2.1 with dynamic client registration so Claude/ChatGPT connectors can sign users in without copying tokens.
- **Injection defence** is pattern-based at the data boundary plus structural (no address/confirmation inputs the data could steer). Next: a classifier (e.g. Llama Prompt Guard) on merchant-supplied text at ingestion.
- **Next features:** group carts via share links, OAuth for MCP, a weather-aware suggestion tool, and richer eval scenarios (multi-turn edits, Hinglish, adversarial merchants).
