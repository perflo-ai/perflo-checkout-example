// The example's Checkout calls, one function per documented step. Source: docs.perflo.ai/products/checkout/*.
import { Perflo, PerfloError, type List, type Money } from "./perflo.ts";

export type User = { id: string; external_user_id: string | null; products?: { checkout?: { status: string } } };
export type ConnectLink = { id: string; url: string | null; status: "open" | "completed" | "expired"; user: string; expires_at: string };
export type OrderStatus = "processing" | "requires_action" | "ready" | "completed" | "canceled" | "expired" | "declined" | "failed";
export type Order = {
  id: string; status: OrderStatus; user: string; amount: Money;
  merchant: { name: string; domain?: string }; description?: string; external_order_id?: string;
  card: string | null; last4: string | null; card_expires_at: string | null; next_action: { type: "add_money" | "identity_check" | "reconnect"; url?: string } | null;
  decline_reason: string | null; charges: Record<string, Money | null>; livemode: boolean; created_at: string;
};
export type CardReveal = { reveal_url: string; headers: Record<string, string>; expires_in: number };

export const FINAL: OrderStatus[] = ["completed", "canceled", "expired", "declined", "failed"];

export class Checkout {
  constructor(private readonly api: Perflo) {}

  ensureUser(customerId: string) {
    return this.api.post<User>("/users", { external_user_id: customerId }, { idempotencyKey: `user-${customerId}` });
  }

  getUser(id: string) {
    return this.api.get<User>(`/users/${id}`);
  }

  /** Show the url in an iframe on an allowed website. The url is only in this answer. */
  createConnectLink(user: string, person: { email?: string; first_name?: string; last_name?: string } = {}) {
    return this.api.post<ConnectLink>("/checkout/connect_links", { user, ...person });
  }

  getConnectLink(id: string) {
    return this.api.get<ConnectLink>(`/checkout/connect_links/${id}`);
  }

  balance(user: string) {
    return this.api.get<{ object: "balance"; user: string; available: Money }>("/checkout/balance", { query: { user } });
  }

  limits(user: string) {
    return this.api.get<unknown>("/checkout/spending_limits", { query: { user } });
  }

  /** Opens the limits page for the person. A suggested amount is optional; the person decides. */
  requestMonthlyLimit(user: string, suggested: string | null) {
    return this.api.post<{ id: string; status: string; approval_url: string; expires_at: string }>("/checkout/spending_limits", {
      user,
      ...(suggested ? { limit: { amount: suggested, currency: "USD" }, period: "month" } : {}),
    });
  }

  /** Opens in a new tab: the person adds money with a card. */
  topUp(user: string, amount: Money) {
    return this.api.post<{ id: string; url: string; status: string }>("/checkout/top_ups", { user, amount });
  }

  /** One order per purchase. Our own purchase id is both the Idempotency-Key and external_order_id, so a retry never buys twice. */
  createOrder(user: string, purchase: { orderId: string; amount: string; shop: string; domain: string; description: string }) {
    return this.api.post<Order>(
      "/checkout/orders",
      {
        user,
        amount: { amount: purchase.amount, currency: "USD" },
        merchant: { name: purchase.shop, domain: purchase.domain },
        description: purchase.description,
        external_order_id: purchase.orderId,
      },
      { idempotencyKey: `order-${purchase.orderId}` },
    );
  }

  getOrder(id: string) {
    return this.api.get<Order>(`/checkout/orders/${id}`);
  }

  listOrders(user: string) {
    return this.api.get<List<Order>>("/checkout/orders", { query: { user } });
  }

  async cancelOrder(id: string): Promise<Order> {
    try {
      return await this.api.post<Order>(`/checkout/orders/${id}/cancel`);
    } catch (e) {
      if (e instanceof PerfloError && e.code === "payment_state_conflict") return this.getOrder(id);
      throw e;
    }
  }

  /** Checkout sends no order webhooks: read the order until it leaves processing. */
  async waitWhileProcessing(id: string, timeoutMs = 120_000): Promise<Order> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const o = await this.getOrder(id);
      if (o.status !== "processing" || Date.now() > end) return o;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  /**
   * Card details, for the agent's own checkout form only. Fetch reveal_url once, from the server,
   * with exactly the headers given, within 60 seconds. Keep the answer in memory; never log or store it.
   */
  async revealCard(card: string): Promise<Record<string, unknown>> {
    const r = await this.api.post<CardReveal>(`/checkout/cards/${card}/reveal`);
    const res = await fetch(r.reveal_url, { headers: r.headers });
    if (!res.ok) throw new Error(`reveal failed: HTTP ${res.status}`);
    return res.json() as never;
  }
}

/** What the app tells the person when an order needs them, from "Orders > Handle requires_action". */
export function actionMessage(o: Order): string | null {
  switch (o.next_action?.type) {
    case "add_money": return "Your balance is too low for this purchase. Add money and the agent carries on.";
    case "identity_check": return "Perflo needs to check who you are first. It takes a few minutes.";
    case "reconnect": return "Please connect Perflo again to keep buying.";
    default: return null;
  }
}
