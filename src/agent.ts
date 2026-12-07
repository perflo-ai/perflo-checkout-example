// The shopping agent: a Playwright browser that opens the shop's own checkout page, types the
// order's card into it and presses Pay. Plug your own browsing agent in here.
// The card lives in memory for this one call. Never log it, store it or send it to the customer's browser.
import { chromium } from "playwright";

export type Card = { number: string; expMonth: string; expYear: string; cvc: string; name: string };
export type Purchase = { item: string; amount: string };
export type ShopResult = { placed: boolean; message: string };

/** The demo shop. It runs only inside the agent's browser, charges nothing, and never shows or sends the card. */
export const DEMO_SHOP = { name: "Northwind Supply", domain: "northwind-supply.example", checkoutUrl: "https://northwind-supply.example/checkout" };

const text = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "");

/**
 * The reveal answers { success, data: { card_number, cvv, exp_month, exp_year, ... } }.
 * Field names are not documented, so accept both spellings seen in Perflo's services, with
 * or without the data wrapper. Errors name the missing field only, never a value.
 */
export function readCard(answer: Record<string, unknown>): Card {
  const raw = answer.data && typeof answer.data === "object" ? (answer.data as Record<string, unknown>) : answer;
  const card = {
    number: text(raw.number ?? raw.card_number).replace(/\s+/g, ""),
    expMonth: text(raw.exp_month).padStart(2, "0"),
    expYear: text(raw.exp_year).slice(-2),
    cvc: text(raw.cvc ?? raw.cvv),
    name: text(raw.holder_name ?? raw.name) || "Card holder",
  };
  for (const field of ["number", "expMonth", "expYear", "cvc"] as const) {
    if (!card[field] || card[field] === "0") throw new Error(`card reveal has no ${field}`);
  }
  return card;
}

/** Opens the shop's checkout, fills in the card and pays. True only when the shop confirms the order. */
export async function buyAtShop(card: Card, purchase: Purchase, opts: { headless?: boolean } = {}): Promise<ShopResult> {
  const browser = await chromium.launch({ headless: opts.headless ?? true });
  try {
    const context = await browser.newContext();
    // The demo shop is served from memory; a real agent would browse to the real shop instead.
    await context.route(`https://${DEMO_SHOP.domain}/**`, (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: shopPage(purchase) }),
    );
    const page = await context.newPage();
    await page.goto(DEMO_SHOP.checkoutUrl);
    await page.getByLabel("Name on card").fill(card.name);
    await page.getByLabel("Card number").fill(card.number);
    await page.getByLabel("Expiry (MM/YY)").fill(`${card.expMonth}/${card.expYear}`);
    await page.getByLabel("Security code").fill(card.cvc);
    await page.getByRole("button", { name: /^Pay/ }).click();
    const result = page.locator("#result");
    await result.waitFor({ state: "visible", timeout: 15_000 });
    const message = (await result.textContent())?.trim() ?? "";
    return { placed: (await result.getAttribute("data-placed")) === "true", message };
  } finally {
    await browser.close();
  }
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** A plain shop checkout page. It checks the fields' shape, clears them, and sends nothing anywhere. */
function shopPage(p: Purchase): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Checkout · ${DEMO_SHOP.name}</title>
<style>body{font:15px system-ui,sans-serif;max-width:420px;margin:40px auto;color:#1f2937}label{display:block;margin:12px 0 4px}
input{width:100%;padding:8px;box-sizing:border-box}button{margin-top:16px;padding:10px 16px}</style></head><body>
<h1>${DEMO_SHOP.name}</h1><p>${escapeHtml(p.item)} · $${escapeHtml(p.amount)}</p>
<form id="pay" novalidate>
<label for="name">Name on card</label><input id="name" autocomplete="cc-name">
<label for="number">Card number</label><input id="number" autocomplete="cc-number" inputmode="numeric">
<label for="exp">Expiry (MM/YY)</label><input id="exp" autocomplete="cc-exp">
<label for="cvc">Security code</label><input id="cvc" autocomplete="cc-csc" inputmode="numeric">
<button>Pay $${escapeHtml(p.amount)}</button></form>
<p id="result" hidden></p>
<script>
document.getElementById("pay").onsubmit = (e) => {
  e.preventDefault();
  const v = (id) => document.getElementById(id).value.replace(/\\s+/g, "");
  const ok = /^\\d{13,19}$/.test(v("number")) && /^(0[1-9]|1[0-2])\\/\\d{2}$/.test(v("exp")) && /^\\d{3,4}$/.test(v("cvc"));
  for (const id of ["name", "number", "exp", "cvc"]) document.getElementById(id).value = "";
  const r = document.getElementById("result");
  r.dataset.placed = String(ok);
  r.textContent = ok ? "Order placed (demo, not charged)." : "The card details were not complete.";
  r.hidden = false;
};
</script></body></html>`;
}
