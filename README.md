# Perflo Checkout example

A "buy it for me" agent on [Perflo Checkout](https://docs.perflo.ai/products/checkout/overview). The customer says what to buy. The app makes one Perflo Checkout order for that purchase, and its agent pays **at the shop's own checkout page** with the order's card. The money comes from the customer's prepaid Perflo balance, and the customer, not the app, sets how much it may spend per purchase and per month.

It follows [docs.perflo.ai](https://docs.perflo.ai) and runs against the Perflo sandbox.

| Who | What they do |
| :- | :- |
| The customer | Connects their Perflo account once, in a frame on the app, and sets limits. Adds money by card. Says what to buy. |
| The app (you, the builder) | Creates a Perflo user per customer, shows the connect page, creates one order per purchase, and gives the card to its agent. |
| The agent | Opens the shop's checkout page, types in the order's card and presses Pay. |
| Perflo Checkout | Holds the balance, enforces the customer's limits, makes a card for each order, and returns unspent money. |

## How a purchase works

```text
Customer: "USB-C cable, 2 m, $12.99"
  App ──POST /v1/checkout/orders (Idempotency-Key and external_order_id = the purchase id)
     ├─ 403 spending_limit_exceeded ──▶ "over your per-purchase limit"
     └─ 201 processing ──▶ read the order
           ├─ requires_action add_money ──▶ "Add money" opens in a new tab; the same order continues
           ├─ requires_action identity_check / reconnect ──▶ show next_action.url in a frame
           └─ ready ──▶ POST /v1/checkout/cards/{card}/reveal ──▶ fetch reveal_url once, in memory
                        ──▶ agent (Playwright) opens the shop's checkout, fills in the card, presses Pay
                        ──▶ read the order until completed
  Agent cannot pay? POST /v1/checkout/orders/{id}/cancel: unspent money goes back.
```

Checkout sends no webhooks for orders, so the app reads the order.

**Sandbox demo.** The agent shops at **Northwind Supply**, a test checkout page served inside the agent's browser (`https://northwind-supply.example/checkout`). It checks that the card fields are filled in, then answers "Order placed (demo, not charged)". It never charges, stores, shows or sends the card. The sandbox has no shop that can charge a Checkout card, so an order there never reaches `completed`: after the demo payment the app cancels the order and the money goes back to the balance. A live app waits for `completed` instead.

## What is in this repo

| File | What it does | Docs page |
| :- | :- | :- |
| `src/perflo.ts` | API client: Bearer key, Idempotency-Key on every POST, retries on the documented codes, errors by `code`. | [API basics](https://docs.perflo.ai/api-reference/api-basics) |
| `src/checkout.ts` | One function per Checkout step: users, connect links, balance, top-ups, limits, orders, reveal, cancel. | [Checkout](https://docs.perflo.ai/products/checkout/overview) |
| `src/agent.ts` | The agent: a Playwright browser that pays at the shop's checkout page. Also the demo shop. | [Orders](https://docs.perflo.ai/products/checkout/orders) |
| `src/server.ts` | The customer-facing app (Express over https) and its routes. | |
| `public/index.html` | The customer's page: connect, balance, limits, new purchase, purchases. | [Connect people](https://docs.perflo.ai/products/checkout/connect-people) |
| `scripts/e2e-sandbox.ts` | Checks against the sandbox. Part 2 runs once a person has connected and added money. | |
| `scripts/agent-demo-shop.ts` | Checks the agent fills in and submits the demo checkout, with a public test card number. No Perflo call. | |

## What you bring

This repo shows the Perflo side. For a real app you add:

1. **An agent browser.** The agent shops in Playwright with Chromium (`npx playwright install chromium`). It runs headless on your server and types in the card it gets from Perflo for each order.
2. **Your agent's shopping logic.** Finding the shop, filling the cart and pressing Pay. Here the agent pays at a demo checkout page that charges nothing.
3. **Customer accounts and a database.** The sign-in and in-memory storage here are for the demo. Store each Perflo `usr_` ID next to your customer.
4. **A website Perflo knows.** The connect page opens only on a website you added in **Checkout > Setup**, over https. If you show it in a frame, let the frame use passkeys: `allow="publickey-credentials-create; publickey-credentials-get"`.
5. **A Perflo server key.** A sandbox key (`sk_test_`) with Checkout ticked to start, and a live key once Checkout is approved for production.

## Set up Checkout in the dashboard first

The API cannot do these steps. In the Perflo dashboard, with the switch on **Sandbox**:

1. **Developers > Keys**: create a server key and tick **Checkout**.
2. **Branding**: set a display name (and a logo if you like). Customers see it on the connect page.
3. **Checkout > Setup**: enter your website's domain.
4. **Checkout > Setup > Allowed websites**: add `https://localhost:4443` (the origin this app runs on), and later your real https origin.

Until step 4 is done, connect links are created but their page answers `404 Not found`.

## Run it

Needs Node 18 or later and `openssl`.

```bash
npm install
npx playwright install chromium
cp .env.example .env        # paste your sk_test_ server key
npm run cert                # a local certificate for https://localhost (your browser warns once)
set -a; . ./.env; set +a
npm run server              # https://localhost:4443
```

1. Open https://localhost:4443 and accept the local certificate.
2. Sign in with any handle and press **Connect Perflo**. Sign in to Perflo, then set your limits.
3. Enter an amount and press **Add money**. Use the test card `4242 4242 4242 4242`, any future expiry, any CVC.
4. Ask for something of at least $10.00. A person's first order must be at least $10.00 in the sandbox ($5.00 in production). A smaller one is declined with `amount_invalid`.

### Run the checks

```bash
npm run test:agent                           # the agent at the demo checkout, no Perflo call
set -a; . ./.env; set +a
npm run e2e                                  # part 1: no person needed
PERFLO_CUSTOMER=<your handle> npm run e2e    # part 2: after you connected and added money in the app
```

## Production notes

* Swap the in-memory maps for your database. Store the Perflo `usr_` ID next to your customer.
* Use your purchase's own ID as both `Idempotency-Key` and `external_order_id`: a retry can never buy twice.
* Card details: fetch `reveal_url` once, from the server, within 60 seconds. Keep them in memory only, for the agent's one checkout. Never log them, store them or send them to a browser.
* Point the agent at the real shop's checkout instead of the demo shop, and wait for the order to reach `completed`.
* Cancel every order your agent will not use, so its money goes back to the customer.
* Go live: see [Checkout go-live](https://docs.perflo.ai/products/checkout/go-live).
