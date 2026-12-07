// Perflo Checkout example: a "buy it for me" agent. The customer says what to buy; the app makes one
// Perflo Checkout order per purchase, and the agent pays at the shop's own checkout page with that
// order's card. The customer's prepaid balance and their own limits cap every purchase.
// In-memory state keeps the example short.
import express from "express";
import { createServer as createHttps } from "node:https";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Perflo, PerfloError } from "./perflo.ts";
import { Checkout, actionMessage, FINAL, type Order } from "./checkout.ts";
import { buyAtShop, readCard, DEMO_SHOP } from "./agent.ts";

const KEY = process.env.PERFLO_API_KEY ?? "";
const PORT = Number(process.env.PORT ?? 4443);
// Checkout pages open only in a frame on an allowed website, and allowed websites must be https.
// Run behind an https tunnel (set PUBLIC_URL), or give a local certificate (HTTPS_CERT, HTTPS_KEY).
const PUBLIC_URL = process.env.PUBLIC_URL ?? `https://localhost:${PORT}`;

const checkout = new Checkout(new Perflo(KEY));

type Status = Order["status"] | "creating" | "paying" | "over_limit";
type Purchase = {
  id: string; customer: string; item: string; amount: string; shop: string;
  orderId: string | null; status: Status; note: string;
  action: { type: string; url: string | null; message: string } | null; createdAt: string;
};
const customers = new Map<string, { perfloUser: string; connectLink: string | null }>();
const purchases = new Map<string, Purchase>();

const app = express();
app.use(express.json());
app.use(express.static(fileURLToPath(new URL("../public", import.meta.url))));

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function me(req: express.Request) {
  const id = String(req.header("x-customer") ?? "");
  if (!/^[a-zA-Z0-9_-]{3,64}$/.test(id)) throw new HttpError(401, "Sign in first.");
  let c = customers.get(id);
  if (!c) {
    const user = await checkout.ensureUser(id);
    c = { perfloUser: user.id, connectLink: null };
    customers.set(id, c);
  }
  return { id, ...c, record: c };
}

const route = (fn: (req: express.Request) => Promise<unknown>) => (req: express.Request, res: express.Response) =>
  fn(req).then((b) => res.json(b)).catch((e) => {
    if (e instanceof HttpError) return res.status(e.status).json({ message: e.message });
    if (e instanceof PerfloError) {
      console.error(e.message); // code and request id; never card details
      const status = e.code === "user_not_connected" ? 409 : 502;
      return res.status(status).json({ message: friendly(e), code: e.code, request_id: e.requestId });
    }
    console.error(e instanceof Error ? e.message : e);
    res.status(500).json({ message: "Something went wrong." });
  });

function friendly(e: PerfloError) {
  switch (e.code) {
    case "user_not_connected": return "Connect your Perflo account first.";
    case "checkout_not_connected": return "This app is not set up with Perflo yet.";
    case "spending_limit_exceeded": return "This purchase is over a limit you set.";
    default: return "Perflo could not do that right now. Try again in a minute.";
  }
}

// Connect: one link per attempt, shown in a frame on this page. Its url only exists in this answer.
app.post("/api/connect", route(async (req) => {
  const c = await me(req);
  const link = await checkout.createConnectLink(c.perfloUser);
  c.record.connectLink = link.id;
  return { url: link.url, expires_at: link.expires_at };
}));

app.get("/api/me", route(async (req) => {
  const c = await me(req);
  const user = await checkout.getUser(c.perfloUser);
  const status = user.products?.checkout?.status ?? "none";
  const mine = [...purchases.values()].filter((p) => p.customer === c.id).reverse();
  if (status !== "active") return { connected: false, status, purchases: mine };
  const [balance, limits] = await Promise.all([checkout.balance(c.perfloUser), checkout.limits(c.perfloUser)]);
  return { connected: true, status, balance: balance.available, limits, shop: DEMO_SHOP.name, purchases: mine };
}));

app.post("/api/top-up", route(async (req) => {
  const c = await me(req);
  const amount = String(req.body?.amount ?? "25.00");
  if (!/^\d{1,4}\.\d{2}$/.test(amount)) throw new HttpError(400, "Enter an amount like 25.00.");
  const t = await checkout.topUp(c.perfloUser, { amount, currency: "USD" });
  return { url: t.url }; // opens in a new tab, never in a frame
}));

app.post("/api/limits", route(async (req) => {
  const c = await me(req);
  // Opens the person's own limits page; they choose the amount. Show approval_url in a frame.
  const lim = await checkout.requestMonthlyLimit(c.perfloUser, null);
  return { approval_url: lim.approval_url, expires_at: lim.expires_at };
}));

app.post("/api/purchases", route(async (req) => {
  const c = await me(req);
  const b = req.body ?? {};
  const p: Purchase = {
    id: randomUUID(), customer: c.id, item: String(b.item ?? "").slice(0, 80).trim(), amount: String(b.amount ?? ""),
    shop: DEMO_SHOP.name, orderId: null, status: "creating", note: "", action: null, createdAt: new Date().toISOString(),
  };
  if (!p.item) throw new HttpError(400, "Say what to buy.");
  if (!/^\d{1,4}\.\d{2}$/.test(p.amount)) throw new HttpError(400, "Enter the price like 24.99.");
  purchases.set(p.id, p);
  void runPurchase(p, c.perfloUser);
  return p;
}));

app.post("/api/purchases/:id/cancel", route(async (req) => {
  const c = await me(req);
  const p = purchases.get(String(req.params.id));
  if (!p || p.customer !== c.id || !p.orderId) throw new HttpError(404, "No such purchase.");
  apply(p, await checkout.cancelOrder(p.orderId));
  return p;
}));

async function runPurchase(p: Purchase, user: string) {
  try {
    // Our purchase id is the order's external_order_id and Idempotency-Key: a retry never buys twice.
    const created = await checkout.createOrder(user, {
      orderId: p.id, amount: p.amount, shop: DEMO_SHOP.name, domain: DEMO_SHOP.domain, description: p.item,
    });
    p.orderId = created.id;
    let order: Order = created;
    // Perflo making the card (processing) can take a few minutes. Waiting for the person
    // (add money, identity check, reconnect): show them the link. Keep reading either way.
    for (let i = 0; (order.status === "processing" || order.status === "requires_action") && i < 450; i++) {
      apply(p, order);
      await new Promise((r) => setTimeout(r, 4000));
      order = await checkout.getOrder(order.id);
    }
    apply(p, order);
    if (order.status !== "ready" || !order.card) return;

    // Ready: read the card once, in memory, and hand it straight to the agent. Nothing else sees it.
    p.status = "paying";
    const shop = await buyAtShop(readCard(await checkout.revealCard(order.card)), { item: p.item, amount: p.amount });

    // The sandbox has no shop that can charge this card, so the order would wait
    // until it expires. Cancel it so the money goes back. A live app waits for "completed" instead.
    apply(p, await checkout.cancelOrder(order.id));
    p.note = shop.placed
      ? `The agent paid at ${DEMO_SHOP.name}'s checkout. Demo shop, so nothing was charged: we canceled the order and the money went back to your balance.`
      : `The agent could not pay at ${DEMO_SHOP.name}. We canceled the order and the money went back to your balance.`;
  } catch (e) {
    if (e instanceof PerfloError && e.code === "spending_limit_exceeded") {
      const reason = (e.details as { reason?: string } | undefined)?.reason;
      Object.assign(p, { status: "over_limit", note: overLimit(reason) });
      return;
    }
    Object.assign(p, { status: "failed", note: e instanceof PerfloError ? friendly(e) : "The agent stopped. Nothing was charged." });
    console.error(e instanceof Error ? e.message : e); // never card details: readCard errors name the field only
    if (p.orderId) await checkout.cancelOrder(p.orderId).catch(() => {});
  }
}

function overLimit(reason?: string) {
  if (reason === "over_order_limit") return "This is over your per-purchase limit. Raise it, or pick something cheaper.";
  if (reason === "over_monthly_limit") return "This would go over your monthly limit.";
  return "This is over a limit you set. Nothing was charged.";
}

function apply(p: Purchase, o: Order) {
  p.status = o.status;
  const message = actionMessage(o);
  p.action = o.next_action && message ? { type: o.next_action.type, url: o.next_action.url ?? null, message } : null;
  if (o.status === "declined") p.note = `Perflo declined this purchase (${o.decline_reason ?? "no reason given"}). Nothing was charged.`;
  if (o.status === "completed") p.note = `Bought. The shop took $${o.charges.amount_spent?.amount ?? p.amount}.`;
  if (o.status === "canceled") p.note = `Canceled. $${o.charges.amount_returned?.amount ?? p.amount} went back to your balance.`;
  if (o.status === "expired") p.note = "This purchase expired before the shop charged it.";
  if (o.status === "processing") p.note = "Perflo is making the card. This can take a few minutes.";
  if (o.status === "ready") p.note = "";
  if (o.status === "failed") p.note = "Perflo could not make a card for this purchase. Nothing was charged.";
  if (FINAL.includes(o.status)) p.action = null;
}

if (process.env.HTTPS_CERT && process.env.HTTPS_KEY) {
  createHttps({ cert: readFileSync(process.env.HTTPS_CERT), key: readFileSync(process.env.HTTPS_KEY) }, app)
    .listen(PORT, () => console.log(`Perflo Checkout example on ${PUBLIC_URL}`));
} else {
  app.listen(PORT, () => console.log(`Perflo Checkout example on http://localhost:${PORT} (put an https tunnel in front: PUBLIC_URL=${PUBLIC_URL})`));
}
