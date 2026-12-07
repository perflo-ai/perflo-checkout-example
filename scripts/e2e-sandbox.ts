// End-to-end run of the Perflo Checkout example against the Perflo sandbox.
// Part 1 needs only the key. Part 2 needs a person who finished the connect page and added money:
//   PERFLO_CUSTOMER=<the handle you connected with> npm run e2e
import { writeFileSync, mkdirSync } from "node:fs";
import { Perflo, PerfloError } from "../src/perflo.ts";
import { Checkout, FINAL } from "../src/checkout.ts";
import { buyAtShop, readCard, DEMO_SHOP } from "../src/agent.ts";

const api = new Perflo(process.env.PERFLO_API_KEY ?? "");
const checkout = new Checkout(api);
const results: { step: string; ok: boolean; note: string }[] = [];
const check = (step: string, ok: boolean, note = "") => {
  results.push({ step, ok, note });
  console.log(`${ok ? "PASS" : "FAIL"}  ${step}${note ? `  (${note})` : ""}`);
};
const expectError = async (step: string, fn: () => Promise<unknown>, status: number, code: string) => {
  try {
    await fn();
    check(step, false, "no error");
  } catch (e) {
    const ok = e instanceof PerfloError && e.status === status && e.code === code;
    check(step, ok, e instanceof PerfloError ? `${e.status} ${e.code}` : String(e));
  }
};
const raw = async (path: string, init: RequestInit) => {
  const res = await fetch(`https://api-sandbox.perflo.ai/v1${path}`, {
    ...init, headers: { Authorization: `Bearer ${process.env.PERFLO_API_KEY}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
  return { status: res.status, replayed: res.headers.get("idempotent-replayed"), body: await res.json() };
};
mkdirSync(".e2e", { recursive: true });

async function part1() {
  const who = await api.get<{ mode: string; covers: string[] }>("/whoami");
  check("whoami: test key covers checkout", who.mode === "test" && who.covers.includes("checkout"), who.covers.join(","));

  const customer = `checkout-example-e2e-${Date.now()}`;
  const user = await checkout.ensureUser(customer);
  check("user created; checkout status none", (await checkout.getUser(user.id)).products?.checkout?.status === "none", user.id);

  const link = await checkout.createConnectLink(user.id, { email: "person@example.com", first_name: "Sam", last_name: "Rivera" });
  check("connect link: 201 open, url on checkout-sandbox", link.status === "open" && new URL(link.url!).host === "checkout-sandbox.perflo.ai");
  const read = await checkout.getConnectLink(link.id);
  check("connect link read never returns url", !read.url, "field absent; Vault card links return url: null instead");

  // The page itself: a plain GET as the browser frame would make it.
  const page = await fetch(link.url!, { headers: { Accept: "text/html" }, signal: AbortSignal.timeout(30_000) });
  check("connect page opens (HTTP 200; 404 means no Allowed websites saved)", page.status === 200, `HTTP ${page.status} ${(await page.text()).slice(0, 40)}`);

  const order = { user: user.id, amount: { amount: "10.00", currency: "USD" }, merchant: { name: DEMO_SHOP.name, domain: DEMO_SHOP.domain }, external_order_id: `e2e-${Date.now()}` };
  await expectError("order for an unconnected person -> 403 user_not_connected", () => api.post("/checkout/orders", order), 403, "user_not_connected");
  const noKey = await raw("/checkout/orders", { method: "POST", body: JSON.stringify(order) });
  check("order without Idempotency-Key -> 400 idempotency_key_required", noKey.status === 400 && noKey.body.error?.code === "idempotency_key_required", `${noKey.status} ${noKey.body.error?.code}`);
  const extra = await raw("/checkout/orders", { method: "POST", headers: { "Idempotency-Key": `x-${Date.now()}` }, body: JSON.stringify({ ...order, colour: "red" }) });
  check("order with an unknown field -> 400", extra.status === 400, `${extra.status} ${extra.body.error?.code} param=${extra.body.error?.param}`);
  await expectError("balance for an unconnected person -> 403 user_not_connected", () => checkout.balance(user.id), 403, "user_not_connected");
  return user.id;
}

async function part2(customer: string) {
  const user = await checkout.ensureUser(customer);
  const u = await checkout.getUser(user.id);
  check("connected person: checkout status active", u.products?.checkout?.status === "active", u.products?.checkout?.status);
  const bal = await checkout.balance(user.id);
  check("balance reads", !!bal.available, `${bal.available.amount} ${bal.available.currency}`);
  const lims = await checkout.limits(user.id);
  check("limits read", !!lims, JSON.stringify(lims).slice(0, 200));

  const purchaseId = `purchase-${Date.now()}`;
  const purchase = { orderId: purchaseId, amount: "10.00", shop: DEMO_SHOP.name, domain: DEMO_SHOP.domain, description: "USB-C cable, 2 m" };
  const created = await checkout.createOrder(user.id, purchase);
  check("order created", created.id.startsWith("ord_"), `${created.id} ${created.status}`);
  const replay = await raw("/checkout/orders", {
    method: "POST", headers: { "Idempotency-Key": `order-${purchaseId}` },
    body: JSON.stringify({ user: user.id, amount: { amount: "10.00", currency: "USD" }, merchant: { name: purchase.shop, domain: purchase.domain }, description: purchase.description, external_order_id: purchaseId }),
  });
  check("same key, same body -> replay with Idempotent-Replayed", replay.replayed === "true" && replay.body.id === created.id, `${replay.status} replayed=${replay.replayed}`);
  await expectError("same key, different body -> 422 idempotency_key_reused",
    () => api.post("/checkout/orders", { user: user.id, amount: { amount: "11.00", currency: "USD" }, merchant: { name: purchase.shop, domain: purchase.domain }, external_order_id: purchaseId }, { idempotencyKey: `order-${purchaseId}` }),
    422, "idempotency_key_reused");
  await expectError("new key, same external_order_id -> 400 invalid_request",
    () => api.post("/checkout/orders", { user: user.id, amount: { amount: "10.00", currency: "USD" }, merchant: { name: purchase.shop, domain: purchase.domain }, external_order_id: purchaseId }),
    400, "invalid_request");

  let order = await checkout.waitWhileProcessing(created.id, 10 * 60_000); // making a card can take minutes
  check("order leaves processing", order.status !== "processing", `${order.status} next_action=${order.next_action?.type ?? "-"}`);
  if (order.status === "requires_action") {
    check("requires_action carries a next_action url", !!order.next_action?.url, order.next_action?.type);
    console.log("ACTION NEEDED: open the next_action url as the person, then rerun part 2.");
  }
  if (order.status === "ready" && order.card) {
    check("ready order has card and last4", !!order.last4, `last4 ${order.last4}`);
    const r = await api.post<{ reveal_url: string; headers: Record<string, string>; expires_in: number }>(`/checkout/cards/${order.card}/reveal`);
    check("reveal: url, headers, 60 s", !!r.reveal_url && r.expires_in === 60);
    const first = await fetch(r.reveal_url, { headers: r.headers });
    const details = (await first.json()) as Record<string, unknown>;
    check("reveal fetch works once; fields (names only)", first.ok, Object.keys(details).join(","));
    const second = await fetch(r.reveal_url, { headers: r.headers });
    check("second fetch of the same reveal is refused", !second.ok, `HTTP ${second.status}`);
    const shop = await buyAtShop(readCard(details), { item: purchase.description, amount: purchase.amount });
    check("agent pays at the demo shop's checkout with the order's card", shop.placed, shop.message);
    // No sandbox shop can charge the card, so cancel it: unspent money goes back.
    order = await checkout.cancelOrder(order.id);
    check("cancel ready order -> canceled, amount returned", order.status === "canceled", `${order.status} returned=${order.charges.amount_returned?.amount}`);
    const again = await checkout.cancelOrder(order.id);
    check("cancel again -> 200 same order", again.status === "canceled");
  }
  check("order ends in a known state", [...FINAL, "requires_action", "ready"].includes(order.status), order.status);

  await expectError("order over the person's per-order limit -> 403 spending_limit_exceeded",
    () => checkout.createOrder(user.id, { ...purchase, orderId: `big-${Date.now()}`, amount: "9999.00" }), 403, "spending_limit_exceeded");
}

const main = async () => {
  await part1();
  if (process.env.PERFLO_CUSTOMER) await part2(process.env.PERFLO_CUSTOMER);
  else console.log("\nPart 2 skipped: connect a person in the app and add money, then set PERFLO_CUSTOMER.");
};

main()
  .catch((e) => check("unexpected error", false, String(e?.stack ?? e)))
  .finally(() => {
    writeFileSync(".e2e/results.json", JSON.stringify(results, null, 2));
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n${results.length - failed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  });
