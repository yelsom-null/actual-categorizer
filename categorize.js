// Categorize uncategorized transactions in Actual Budget, using the same rules as the Statement Planner.
//   node categorize.js            preview only: writes proposed-categories.csv, changes nothing
//   node categorize.js --apply    sets the categories in Actual
//   node categorize.js --apply --rules   also adds Actual rules so future bank syncs are categorized automatically
const fs = require("fs"), path = require("path"), readline = require("readline");
const api = require("@actual-app/api");
const SP = require("./statement-rules.js");

const APPLY = process.argv.includes("--apply"), MAKE_RULES = process.argv.includes("--rules"), BANK_SYNC = process.argv.includes("--sync");
// --recheck: also re-sort transactions sitting in "Refunds & other income" (older runs put any unmatched money-in there)
const RECHECK = process.argv.includes("--recheck");
const NEUTRAL = "Transfers (other side not in Actual)";   // your category for transfers whose other side isn't tracked in Actual
// cleaned bank names too vague to learn a category from
const GENERIC = /^(payment|automatic payment|returned payment|interest|interest charge|interest adjustment|cashback|cash redemption|deposit|withdrawal|transfer|check|capital one|zelle|venmo|paypal|atm)\b|^(deposit from|withdrawal to|to )/i;
const stamp = () => new Date().toLocaleString();
const CONFIG = path.join(__dirname, "settings.json");
const WORK = { group: "Work", name: "Work expenses" };   // reimbursed work travel goes here and nets to zero when the company pays you back

function ask(q, hidden) {
  return new Promise((res) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) { rl._writeToOutput = (s) => { if (s.includes(q)) rl.output.write(s); else rl.output.write("*"); }; }
    rl.question(q, (a) => { rl.close(); if (hidden) process.stdout.write("\n"); res(a.trim()); });
  });
}
const money = (cents) => (cents < 0 ? "-$" : "$") + (Math.abs(cents) / 100).toFixed(2);
const csvCell = (v) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

// Statement Planner category -> where it goes in Actual. null = leave alone.
function target(cat) {
  const group = SP.CATS[cat];
  if (cat === "Interest earned") return { income: true, name: cat };
  if (!group || group === "Not counted" || cat === "Uncategorized" || cat === "Capital One card payments") return null;
  if (group === "Travel" || cat === "Food while traveling") return WORK;
  if (group === "Money in") return { income: true, name: cat };
  return { group, name: cat };
}

(async () => {
  let cfg = {}; try { cfg = JSON.parse(fs.readFileSync(CONFIG, "utf8")); } catch (e) {}
  if (!process.stdin.isTTY && (!cfg.serverURL || !cfg.syncId || !process.env.ACTUAL_PASSWORD)) { console.error(`${stamp()}  Not set up yet: run "1 Preview.bat" once, then "3 Turn on daily auto-run.bat".`); process.exit(1); }
  cfg.serverURL = cfg.serverURL || (await ask("Actual server address (for example https://fantastic-coati.pikapod.net): ")) ;
  cfg.syncId = cfg.syncId || (await ask("Budget Sync ID (Actual: Settings > Show advanced settings > Sync ID): "));
  if (cfg.household === undefined) cfg.household = (await ask("Names of people in your household, comma separated (Enter to skip): ")).split(",").map((s) => s.trim()).filter(Boolean);
  if (cfg.creditWords === undefined) cfg.creditWords = "card|credit|venture|quicksilver|savor|discover|citi|amex|macy|synchrony|chase freedom|sapphire";
  fs.writeFileSync(CONFIG, JSON.stringify(cfg, null, 2));
  const password = process.env.ACTUAL_PASSWORD || (await ask("Actual server password: ", true));
  const e2e = process.env.ACTUAL_E2E_PASSWORD ?? (cfg.encrypted ? await ask("End-to-end encryption password: ", true) : "");

  const dataDir = path.join(__dirname, ".actual-cache"); fs.mkdirSync(dataDir, { recursive: true });
  await api.init({ dataDir, serverURL: cfg.serverURL.replace(/\/+$/, ""), password });
  try {
    try { await api.downloadBudget(cfg.syncId, e2e ? { password: e2e } : undefined); }
    catch (e) {
      if (e2e || !/decrypt|encrypt|key|password/i.test(String(e.message || e))) throw e;
      cfg.encrypted = true; fs.writeFileSync(CONFIG, JSON.stringify(cfg, null, 2));
      await api.downloadBudget(cfg.syncId, { password: await ask("This budget is encrypted. End-to-end encryption password: ", true) });
    }
  } catch (e) {
    console.error("\nCouldn't open the budget: " + (e.message || e) + "\nCheck the Sync ID in settings.json (delete the file to re-enter it).");
    await api.shutdown(); process.exit(1);
  }

  if (BANK_SYNC) {   // pull new transactions from SimpleFIN through your Actual server
    try { const r = await api.runBankSync(); console.log(`${stamp()}  Bank sync done${Array.isArray(r) ? `: ${r.length} transactions updated` : ""}.`); }
    catch (e) { console.log(`${stamp()}  Bank sync failed (${e.message || e}); categorizing what's already there.`); }
  }
  // all transactions (needed to spot work trips), and which are uncategorized
  const accounts = (await api.getAccounts()).filter((a) => !a.closed);
  const creditRe = new RegExp(cfg.creditWords, "i");
  const all = [];
  const today = new Date().toISOString().slice(0, 10);
  for (const a of accounts) {
    const list = await api.getTransactions(a.id, "2000-01-01", today);
    for (const t of list) {
      const rows = t.subtransactions && t.subtransactions.length ? [] : [t];   // leave split transactions alone
      for (const r of rows) all.push({ raw: r, acct: a, id: r.id, date: r.date, amount: r.amount / 100, desc: [r.imported_payee || r.payee_name || "", r.notes || ""].filter((x, i, a) => x && (i === 0 || x.toLowerCase() !== a[0].toLowerCase())).join(" | "), payeeKey: (r.imported_payee || "").toLowerCase().replace(/[^a-z& ]+/g, " ").replace(/\s+/g, " ").trim(), accountType: creditRe.test(a.name) ? "credit" : "checking" });
    }
  }
  SP.categorizeAll(all, { household: cfg.household, noIncomeFallback: true, statelessTrips: true });
  const cats = await api.getCategories(), groups = await api.getCategoryGroups();
  const catName = Object.fromEntries(cats.map((c) => [c.id, c.name]));
  const refundsId = (cats.find((c) => c.name === "Refunds & other income") || {}).id;
  const isTodo = (t) => !t.raw.transfer_id && !t.acct.offbudget && (!t.raw.category || (RECHECK && t.raw.category === refundsId));
  const todo = all.filter(isTodo);

  // learn from how you've already categorized the same payee: used when every earlier one agrees
  const seen = {};
  for (const t of all) {
    if (isTodo(t) || !t.raw.category || t.raw.transfer_id || !t.payeeKey || GENERIC.test(t.payeeKey)) continue;
    const n = catName[t.raw.category]; if (!n || /^(Starting Balances|Refunds & other income)$/.test(n)) continue;
    const k = t.payeeKey + (t.raw.amount > 0 && t.accountType !== "credit" ? "+" : "-");   // money in to a bank account is learned separately
    (seen[k] = seen[k] || {})[t.raw.category] = (seen[k][t.raw.category] || 0) + 1;
  }
  for (const t of todo) {
    const h = t.payeeKey && seen[t.payeeKey + (t.raw.amount > 0 && t.accountType !== "credit" ? "+" : "-")];
    const ids = h ? Object.keys(h) : [];
    if (ids.length === 1) { t.learned = { id: ids[0], name: catName[ids[0]] }; t.category = "(learned)"; }
  }
  const incomeGroup = groups.find((g) => g.is_income);
  // transfers between your own accounts: pair each money-out with a matching money-in on another account within 4 days
  // money-out side: own-account transfers, card payments, Zelle/P2P; money-in side: the same kinds, or anything still uncategorized
  const OUT_OK = /Transfer between own accounts|Card payment received|card payments?$| card$|Zelle & P2P sent|Household transfers/;
  const IN_OK = /Transfer between own accounts|Card payment received|Zelle & P2P received|Household transfers in|^Uncategorized$/;
  const pool = todo.filter((t) => OUT_OK.test(t.category));
  const pairs = [], used = new Set();
  const dnum = (d) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 864e5;
  for (const out of pool.filter((t) => t.raw.amount < 0).sort((a, b) => (a.date < b.date ? -1 : 1))) {
    let best = null;
    for (const inn of todo) {
      if (used.has(inn.id) || inn.raw.amount !== -out.raw.amount || inn.acct.id === out.acct.id || !IN_OK.test(inn.category)) continue;
      const gap = Math.abs(dnum(inn.date) - dnum(out.date)); if (gap > 4) continue;
      if (!best || gap < best.gap) best = { inn, gap };
    }
    if (best) { used.add(best.inn.id); used.add(out.id); pairs.push([out, best.inn]); }
  }
  const neutralId = (cats.find((c) => c.name === NEUTRAL) || {}).id;
  const plan = [], skipped = [];
  for (const t of todo) {
    if (used.has(t.id)) continue;
    let tg = t.learned ? { id: t.learned.id, name: t.learned.name, learned: true } : target(t.category);
    // own-account transfer or card payment with no matching other side after 5 days: your neutral transfers category
    if (!tg && /Transfer between own accounts|Card payment received/.test(t.category) && neutralId && dnum(today) - dnum(t.date) > 5) tg = { id: neutralId, name: NEUTRAL };
    if (!tg) { skipped.push(t); continue; }
    plan.push({ t, tg });
  }

  // report
  const report = [["Date", "Account", "Payee", "Amount", "Proposed category", "Group"]]
    .concat(plan.map(({ t, tg }) => [t.date, t.acct.name, t.desc, (t.amount).toFixed(2), tg.name + (tg.learned ? " (from your past choices)" : ""), tg.id ? (groups.find((g) => g.id === (cats.find((c) => c.id === tg.id) || {}).group_id) || {}).name || "" : tg.income ? (incomeGroup ? incomeGroup.name : "Income") : tg.group]))
    .concat(pairs.flatMap(([o, i]) => [[o.date, o.acct.name, o.desc, o.amount.toFixed(2), `Transfer to ${i.acct.name}`, ""], [i.date, i.acct.name, i.desc, i.amount.toFixed(2), `Transfer from ${o.acct.name}`, ""]]))
    .concat(skipped.map((t) => [t.date, t.acct.name, t.desc, (t.amount).toFixed(2), t.category === "Uncategorized" ? "(no match - categorize by hand)" : `(left alone: ${t.category})`, ""]));
  fs.writeFileSync(path.join(__dirname, "proposed-categories.csv"), report.map((r) => r.map(csvCell).join(",")).join("\n"));

  const byCat = {}; for (const { tg, t } of plan) { const k = tg.name; byCat[k] = byCat[k] || { n: 0, sum: 0 }; byCat[k].n++; byCat[k].sum += t.raw.amount; }
  console.log(`\n${todo.length} uncategorized transactions: ${plan.length} can be categorized, ${pairs.length * 2} are transfers between your accounts (${pairs.length} pairs) that can be linked, ${skipped.length} left for you.\n`);
  for (const [k, v] of Object.entries(byCat).sort((a, b) => a[1].sum - b[1].sum)) console.log(`  ${k.padEnd(38)} ${String(v.n).padStart(4)}  ${money(v.sum).padStart(12)}`);
  console.log(`\nFull list: proposed-categories.csv`);

  if (!APPLY) { console.log("\nPreview only, nothing changed. Run again with --apply to set these categories."); await api.shutdown(); return; }

  // create missing groups/categories, then set categories
  const findCat = (name, groupId) => cats.find((c) => c.name.toLowerCase() === name.toLowerCase() && (!groupId || c.group_id === groupId));
  const groupIds = {};
  async function groupId(name) {
    if (groupIds[name]) return groupIds[name];
    const g = groups.find((x) => x.name.toLowerCase() === name.toLowerCase() && !x.is_income);
    groupIds[name] = g ? g.id : await api.createCategoryGroup({ name });
    if (!g) groups.push({ id: groupIds[name], name, is_income: false });
    return groupIds[name];
  }
  async function catId(tg) {
    const gid = tg.income ? (incomeGroup ? incomeGroup.id : await groupId("Income")) : await groupId(tg.group);
    const have = findCat(tg.name, gid) || (tg.income ? null : findCat(tg.name));
    if (have) return have.id;
    const id = await api.createCategory({ name: tg.name, group_id: gid, is_income: !!tg.income });
    cats.push({ id, name: tg.name, group_id: gid }); return id;
  }
  const idFor = {};
  const keyOf = (tg) => tg.id ? "ID:" + tg.id : (tg.income ? "I:" : tg.group + ":") + tg.name;
  for (const { tg } of plan) { const k = keyOf(tg); if (!idFor[k]) idFor[k] = tg.id || (await catId(tg)); }
  let done = 0;
  for (const { t, tg } of plan) { await api.updateTransaction(t.id, { category: idFor[keyOf(tg)] }); done++; }
  console.log(`\nSet categories on ${done} transactions.`);

  // link transfer pairs: point the money-out side at the other account (Actual creates the linked money-in side),
  // then replace the bank's copy of the money-in side with it, keeping its bank id so the next sync doesn't add it again
  const payees = await api.getPayees(); let linked = 0;
  for (const [o, i] of pairs) {
    const tp = payees.find((p) => p.transfer_acct === i.acct.id); if (!tp) continue;
    await api.updateTransaction(o.id, { payee: tp.id, category: null });
    const o2 = (await api.getTransactions(o.acct.id, o.date, o.date)).find((t) => t.id === o.id);
    if (!o2 || !o2.transfer_id) continue;
    await api.deleteTransaction(i.id);
    await api.updateTransaction(o2.transfer_id, { imported_id: i.raw.imported_id || null, imported_payee: i.raw.imported_payee || null, cleared: i.raw.cleared, notes: i.raw.notes || null, date: i.date });
    linked++;
  }
  if (pairs.length) console.log(`Linked ${linked} transfer pairs.`);


  // moves to or from accounts outside Actual aren't spending or income: budget each month's net amount back out of that category so it stays at zero
  if (neutralId) {
    const months = await api.getBudgetMonths(); let zeroed = 0;
    for (const m of months.filter((m) => m <= today.slice(0, 7))) {
      const c = (await api.getBudgetMonth(m)).categoryGroups.flatMap((g) => g.categories).find((c) => c.id === neutralId);
      if (c && c.budgeted !== -c.spent) { await api.setBudgetAmount(m, neutralId, -c.spent); zeroed++; }
    }
    if (zeroed) console.log(`${NEUTRAL}: budget set to cancel out transfers in ${zeroed} month(s).`);
  }

  if (MAKE_RULES) {
    const existing = await api.getRules(); let made = 0;
    const byTarget = {};
    for (const [cat, re] of SP.RULES) { const tg = target(cat); if (!tg) continue; const k = (tg.income ? "I:" : tg.group + ":") + tg.name; (byTarget[k] = byTarget[k] || { tg, res: [] }).res.push(re.source.toLowerCase()); }
    for (const [k, { tg, res }] of Object.entries(byTarget)) {
      if (res.some((s) => /\\[SWDB]/.test(s))) continue;
      const cid = idFor[k] || (await catId(tg));
      const value = res.length === 1 ? res[0] : res.map((s) => `(?:${s})`).join("|");
      if (existing.some((r) => (r.actions || []).some((a) => a.field === "category" && a.value === cid))) continue;   // already has a rule for this category
      await api.createRule({ stage: null, conditionsOp: "or", conditions: [{ field: "imported_payee", op: "matches", value }, { field: "notes", op: "matches", value }], actions: [{ op: "set", field: "category", value: cid }] });
      made++;
    }
    console.log(`Added ${made} rules so future bank syncs are categorized automatically.`);
  }
  await api.sync();
  await api.shutdown();
  console.log("Done. Open Actual to review.");
})().catch(async (e) => { console.error(e); try { await api.shutdown(); } catch (x) {} process.exit(1); });
