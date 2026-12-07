// Proves the agent fills in and submits the demo shop's checkout. No Perflo call: it uses a
// public test card number, the same one every card network publishes for testing.
import { buyAtShop, readCard } from "../src/agent.ts";

const checks: [string, boolean][] = [];
const check = (name: string, ok: boolean) => { checks.push([name, ok]); console.log(`${ok ? "PASS" : "FAIL"}  ${name}`); };

// Both field spellings the reveal may use.
const a = readCard({ number: "4111 1111 1111 1111", exp_month: 4, exp_year: 2030, cvc: "123" });
const b = readCard({ card_number: "4111111111111111", exp_month: "04", exp_year: "30", cvv: "123", holder_name: "Sam Rivera" });
check("reads number, expiry and code from either spelling", a.number === b.number && a.expMonth === "04" && a.expYear === "30" && b.cvc === "123");
// The reveal answers with the card inside "data", as the sandbox does.
const wrapped = readCard({ success: true, data: { card_number: "4111111111111111", exp_month: "04", exp_year: "2030", cvv: "123", holder_name: "Sam Rivera" } });
check("reads the card from the reveal's data field", wrapped.number === a.number && wrapped.expYear === "30" && wrapped.cvc === "123");
let refused = "";
try { readCard({ card_number: "4111111111111111", exp_month: 4, exp_year: 2030 }); } catch (e) { refused = String(e); }
check("a reveal with no security code is refused, naming the field only", refused.includes("no cvc") && !refused.includes("4111"));

const ok = await buyAtShop(a, { item: "USB-C cable, 2 m", amount: "12.99" });
check(`agent pays at the shop: "${ok.message}"`, ok.placed && ok.message === "Order placed (demo, not charged).");
check("the shop's answer shows no card digits", !/\d{4}/.test(ok.message));
const bad = await buyAtShop({ ...a, number: "4111" }, { item: "USB-C cable, 2 m", amount: "12.99" });
check(`a malformed card is not placed: "${bad.message}"`, !bad.placed);

const failed = checks.filter(([, ok]) => !ok).length;
console.log(`\n${checks.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
