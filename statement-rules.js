/* Statement Planner core: PDF/CSV statement parsing, categorization, summaries, projection.
   Pure functions; runs in the browser (window.SP) and in Node (module.exports). */
(function (root) {
  "use strict";
  const MON = "Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec";
  const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
  const STATES = new Set("AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC".split(" "));

  // ---------- small helpers
  const pad2 = (n) => String(n).padStart(2, "0");
  const iso = (y, m, d) => `${y}-${pad2(m + 1)}-${pad2(d)}`;
  const money = (s) => { const v = parseFloat(String(s).replace(/[$,\s]/g, "")); return isNaN(v) ? 0 : v; };
  const round2 = (v) => Math.round(v * 100) / 100;
  function dayNum(isoDate) { const [y, m, d] = isoDate.split("-").map(Number); return Date.UTC(y, m - 1, d) / 86400000; }
  function isoFromDay(n) { const t = new Date(n * 86400000); return iso(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()); }
  function hashStr(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(16); }

  // ---------- PDF text items -> layout lines (similar to pdftotext -layout)
  // pages: [[{str, x, y, w}]]  (y grows upward, as pdf.js gives it)
  function itemsToLines(pages) {
    const out = [];
    for (const items of pages) {
      const rows = [];
      for (const it of items) {
        if (!it.str || !it.str.trim()) continue;
        let row = rows.find((r) => Math.abs(r.y - it.y) <= 2.5);
        if (!row) { row = { y: it.y, items: [] }; rows.push(row); }
        row.items.push(it);
      }
      rows.sort((a, b) => b.y - a.y);
      let lastY = null;
      for (const r of rows) {
        r.items.sort((a, b) => a.x - b.x);
        let line = "", end = null;
        for (const it of r.items) {
          const col = Math.round(it.x / 3.6);
          if (end === null) line = " ".repeat(Math.max(0, col)) + it.str;
          else {
            const gap = it.x - end;
            if (gap < 1.2) line += it.str;
            else if (gap < 7) line += " " + it.str;
            else line = line.padEnd(Math.max(col, line.length + 2)) + it.str;
          }
          end = it.x + (it.w || it.str.length * 4.5);
        }
        if (lastY !== null && lastY - r.y > 16) out.push("");   // paragraph gap -> blank line
        out.push(line.replace(/\s+$/, ""));
        lastY = r.y;
      }
      out.push("\f");
    }
    return out;
  }

  // ---------- statement parsers. Each returns {kind, institution, accounts:[{key,name,last4,type,periodStart,periodEnd,opening,closing,txns:[...]}], meta}
  function detectYearPeriod(text) {
    let m = text.match(new RegExp(`(${MON})[a-z]* (\\d{1,2}),? (\\d{4})\\s*(?:[-–]|to|through)\\s*(${MON})[a-z]* (\\d{1,2}),? (\\d{4})`));
    if (m) return { start: iso(+m[3], MONTHS[m[1]], +m[2]), end: iso(+m[6], MONTHS[m[4]], +m[5]) };
    m = text.match(new RegExp(`(${MON})[a-z]* (\\d{1,2})\\s*[-–]\\s*(${MON})[a-z]* (\\d{1,2}),? (\\d{4})`));
    if (m) { const y2 = +m[5], y1 = MONTHS[m[1]] > MONTHS[m[3]] ? y2 - 1 : y2; return { start: iso(y1, MONTHS[m[1]], +m[2]), end: iso(y2, MONTHS[m[3]], +m[4]) }; }
    m = text.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})\s*(?:-|–|to|through)\s*(\d{1,2})\/(\d{1,2})\/(\d{2,4})/i);
    if (m) { const fy = (y) => (y.length === 2 ? 2000 + +y : +y); return { start: iso(fy(m[3]), +m[1] - 1, +m[2]), end: iso(fy(m[6]), +m[4] - 1, +m[5]) }; }
    return null;
  }
  function dateInPeriod(mon, day, period) {   // pick the year so the date falls in (or nearest) the statement period
    const ey = +period.end.slice(0, 4);
    let best = null;
    for (const y of [ey - 1, ey, ey + 1]) {
      const d = iso(y, mon, day); const n = dayNum(d);
      const dist = Math.max(0, dayNum(period.start) - n, n - dayNum(period.end));
      if (!best || dist < best.dist) best = { d, dist };
    }
    return best.d;
  }

  // Capital One 360 bank statement
  function parseCapOneBank(lines, text) {
    const pm = text.match(new RegExp(`STATEMENT PERIOD[\\s\\S]{0,200}?(${MON}) (\\d{1,2}) - (${MON}) (\\d{1,2}), (\\d{4})`));
    const period = pm ? (() => { const y2 = +pm[5], y1 = MONTHS[pm[1]] > MONTHS[pm[3]] ? y2 - 1 : y2; return { start: iso(y1, MONTHS[pm[1]], +pm[2]), end: iso(y2, MONTHS[pm[3]], +pm[4]) }; })() : detectYearPeriod(text);
    const holder = (lines.find((l) => l.trim()) || "").trim();
    const accounts = []; let acct = null, cur = null, orphan = [];
    const skip = /Page \d+ of|capitalone\.com|STATEMENT PERIOD|DATE\s+DESCRIPTION|CATEGORY\s+AMOUNT|ANNUAL PERCENTAGE|\(APY\)|^\s*CYCLE\s*$|YTD INTEREST|DAYS IN STATEMENT|^\s*[\d.]+%|This Month's Transactions/;
    const amtRe = /([+-])\s*\$([\d,]+\.\d\d)/;
    const flush = () => {
      if (!cur || !acct) { cur = null; return; }
      const txt = cur.lines.join(" ");
      const bal = txt.match(/(Opening|Closing) Balance\s+\$?([\d,]+\.\d\d)/);
      if (bal) { if (bal[1] === "Opening") acct.opening = money(bal[2]); else acct.closing = money(bal[2]); cur = null; return; }
      const m = txt.match(amtRe);
      if (m) {
        let desc = cur.lines.map((l) => l.trim()).join("  ").split(/\s{2,}/).join(" ");
        desc = desc.replace(/[+-]\s*\$[\d,]+\.\d\d|\$[\d,]+\.\d\d/g, "").replace(/\b(Debit|Credit|DEBIT|CREDIT)\b/g, "").replace(new RegExp(`\\b(${MON}) \\d{1,2}\\b`, "g"), "").replace(/\s+/g, " ").trim();
        acct.txns.push({ date: cur.date, desc, amount: money(m[2]) * (m[1] === "+" ? 1 : -1) });
      }
      cur = null;
    };
    for (const raw of lines) {
      if (raw === "\f") { flush(); orphan = []; continue; }
      const t = raw.trim();
      const h = t.match(/^(\S.*?) - (\d{6,})$/);
      if (h && !/Withdrawal|Deposit|Payment/i.test(h[1])) {
        flush(); orphan = [];
        const last4 = h[2].slice(-4);
        acct = { key: "capone360-" + last4, name: h[1].trim(), last4, type: /savings|vacation/i.test(h[1]) ? "savings" : "checking", period, opening: null, closing: null, txns: [] };
        accounts.push(acct); continue;
      }
      if (!acct) continue;
      if (!t) { flush(); continue; }
      if (skip.test(raw)) { flush(); orphan = []; continue; }
      const m = raw.match(new RegExp(`^\\s{0,16}(${MON}) (\\d{1,2})\\s{2,}(.*)`));
      if (m) { flush(); cur = { date: dateInPeriod(MONTHS[m[1]], +m[2], period), lines: orphan.concat([raw]) }; orphan = []; }
      else if (cur) cur.lines.push(raw);
      else orphan.push(raw);
    }
    flush();
    // savings accounts with "Performance" etc. Mark Performance savings as savings
    for (const a of accounts) if (/performance|savings|vacation/i.test(a.name)) a.type = "savings";
    return { kind: "capone-bank", institution: "Capital One 360", holder, period, accounts, holders: holder ? [holder] : [] };
  }

  // Capital One credit card statement
  function parseCapOneCard(lines, text) {
    const pm = text.match(new RegExp(`(${MON}) (\\d{1,2}), (\\d{4}) - (${MON}) (\\d{1,2}), (\\d{4})`));
    const period = { start: iso(+pm[3], MONTHS[pm[1]], +pm[2]), end: iso(+pm[6], MONTHS[pm[4]], +pm[5]) };
    const last4 = (text.match(/ending in (\d{4})/) || [])[1] || "????";
    const product = ((text.match(/([A-Za-z][A-Za-z ]+?) Credit Card \|/) || [])[1] || "Capital One card").trim();
    const meta = {
      newBalance: money((text.match(/New Balance\s+=?\s*\$([\d,]+\.\d\d)/) || text.match(/\$([\d,]+\.\d\d)\s+\$[\d,]+\.\d\d\s*$/m) || [0, "0"])[1]),
      minPayment: money((text.match(/New Balance\s+Minimum Payment Due[\s\S]{0,400}?\$[\d,]+\.\d\d[ \t]+\$([\d,]+\.\d\d)/) || text.match(/Minimum Payment Due[\s\S]{0,120}?\$([\d,]+\.\d\d)/) || [0, "0"])[1]),
      apr: parseFloat((text.match(/Purchases\s+([\d.]+)%/) || [0, "0"])[1]),
      creditLimit: money((text.match(/Credit Limit\s+\$([\d,]+\.\d\d)/) || [0, "0"])[1]),
      interest: money((text.match(/Total Interest for This Period\s+\$([\d,]+\.\d\d)/) || [0, "0"])[1]),
    };
    const nb = text.match(/New Balance\s+=\s*\$([\d,]+\.\d\d)/); if (nb) meta.newBalance = money(nb[1]);
    const dd = text.match(new RegExp(`Payment Due Date:?\\s+(${MON}) (\\d{1,2}), (\\d{4})`)); if (dd) meta.dueDate = iso(+dd[3], MONTHS[dd[1]], +dd[2]);
    meta.closeDate = period.end;
    const acct = { key: "capone-card-" + last4, name: `${product} ${last4}`, last4, type: "credit", period, opening: null, closing: null, txns: [], meta };
    let holder = null, kind = null; const holders = [];
    for (const raw of lines) {
      const h = raw.match(/([A-Z][A-Z .'-]+?) #\d{4}: (Payments, Credits and Adjustments|Transactions|Total)/);
      if (h) { holder = h[1].trim().replace(/\b\w+/g, (w) => w[0] + w.slice(1).toLowerCase()); kind = h[2]; if (!holders.includes(holder)) holders.push(holder); continue; }
      if (/Total Transactions for This Period|^\s*Fees\s*$|Interest Charged\s*$/.test(raw)) holder = null;
      const m = raw.match(new RegExp(`^\\s*(${MON}) (\\d{1,2})\\s+(${MON}) (\\d{1,2})\\s+(.*?)\\s+(-\\s*)?\\$([\\d,]+\\.\\d\\d)\\s*$`));
      if (m && holder && kind !== "Total") {
        const amt = money(m[7]);
        acct.txns.push({ date: dateInPeriod(MONTHS[m[1]], +m[2], period), desc: m[5].replace(/\s+/g, " "), amount: m[6] ? amt : -amt, who: holder });
      }
    }
    if (meta.interest) acct.txns.push({ date: period.end, desc: "INTEREST CHARGE", amount: -meta.interest, who: "" });
    return { kind: "capone-card", institution: "Capital One", period, accounts: [acct], holders };
  }

  // Generic statement: lines that start with a date and end with an amount (and maybe a balance)
  function parseGeneric(lines, text, fileName) {
    const period = detectYearPeriod(text) || null;
    const isCard = /minimum payment|credit limit|new balance|payment due date/i.test(text);
    const yearHint = period ? +period.end.slice(0, 4) : (+(fileName.match(/20\d\d/) || [new Date().getFullYear()])[0]);
    const p = period || { start: `${yearHint}-01-01`, end: `${yearHint}-12-31` };
    const txns = []; let sign = -1;
    const dateRe = new RegExp(`^\\s*((\\d{1,2})/(\\d{1,2})(?:/(\\d{2,4}))?|(${MON})[a-z]* (\\d{1,2}))\\s+(.*)$`);
    for (const raw of lines) {
      const low = raw.toLowerCase();
      if (/deposits|credits|additions|money in/.test(low) && raw.trim().length < 60) sign = 1;
      if (/withdrawals|debits|purchases|checks paid|subtractions|money out|fees|payments made/.test(low) && raw.trim().length < 60) sign = -1;
      const m = raw.match(dateRe); if (!m) continue;
      const rest = m[7];
      const amts = [...rest.matchAll(/(\(?-?\$?[\d,]+\.\d\d\)?-?)/g)];
      if (!amts.length) continue;
      const tail = rest.slice(amts[0].index);
      if (!/^[\s\d$,.()\-+CRDB]*$/i.test(tail)) continue;   // amounts must be at the end of the line
      const a = amts[0][1];
      let v = money(a.replace(/[()]/g, ""));
      const neg = /^\(|-/.test(a) || /\)$|-$/.test(a);
      const desc = rest.slice(0, amts[0].index).replace(/\s+/g, " ").trim();
      if (!desc || /balance|total|beginning|ending/i.test(desc) && desc.length < 30) continue;
      let mon, day;
      if (m[5]) { mon = MONTHS[m[5]]; day = +m[6]; } else { mon = +m[2] - 1; day = +m[3]; }
      if (mon < 0 || mon > 11 || day < 1 || day > 31) continue;
      const date = m[4] ? iso(m[4].length === 2 ? 2000 + +m[4] : +m[4], mon, day) : dateInPeriod(mon, day, p);
      if (isCard) v = neg ? Math.abs(v) : -Math.abs(v);       // card: charges positive on statement, spending is negative here
      else v = neg ? -Math.abs(v) : (amts.length >= 1 && /\+/.test(a) ? Math.abs(v) : sign * Math.abs(v));
      txns.push({ date, desc, amount: v });
    }
    const name = fileName.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").slice(0, 40);
    const dates = txns.map((t) => t.date).sort();
    const per = period || (dates.length ? { start: dates[0], end: dates[dates.length - 1] } : null);
    return { kind: "generic", institution: "Statement", period: per, accounts: [{ key: "generic-" + hashStr(name), name, last4: "", type: isCard ? "credit" : "checking", period: per, txns, needsReview: true }], holders: [] };
  }

  function parseCSV(text, fileName) {
    const rows = []; let row = [], f = "", q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
      else if (c === '"') q = true; else if (c === ",") { row.push(f); f = ""; }
      else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(f); rows.push(row); row = []; f = ""; }
      else f += c;
    }
    if (f || row.length) { row.push(f); rows.push(row); }
    const hi = rows.findIndex((r) => r.some((c) => /date/i.test(c)) && r.some((c) => /amount|debit|credit|withdraw|deposit/i.test(c)));
    if (hi < 0) throw new Error("Couldn't find Date and Amount columns in " + fileName);
    const H = rows[hi].map((h) => h.replace(/^﻿/, "").trim().toLowerCase());
    const col = (re) => H.findIndex((h) => re.test(h));
    const cDate = col(/^(transaction |posted |post )?date|date$/), cDesc = col(/description|payee|merchant|name|memo|details/);
    const cAmt = col(/^amount|amount$/), cDeb = col(/debit|withdraw/), cCred = col(/credit|deposit/);
    const txns = [];
    for (const r of rows.slice(hi + 1)) {
      if (!r[cDate]) continue;
      const ds = r[cDate].trim(); let date;
      let m = ds.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/); if (m) date = iso(+m[1], +m[2] - 1, +m[3]);
      else if ((m = ds.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/))) date = iso(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[1] - 1, +m[2]);
      else continue;
      let v = cAmt >= 0 && r[cAmt] !== "" ? money(r[cAmt].replace(/^\((.*)\)$/, "-$1")) : money(r[cCred] || 0) - Math.abs(money(r[cDeb] || 0));
      txns.push({ date, desc: (r[cDesc] || "").trim(), amount: round2(v) });
    }
    const dates = txns.map((t) => t.date).sort();
    const per = dates.length ? { start: dates[0], end: dates[dates.length - 1] } : null;
    const name = fileName.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").slice(0, 40);
    return { kind: "csv", institution: "CSV", period: per, accounts: [{ key: "csv-" + hashStr(name), name, last4: "", type: "checking", period: per, txns }], holders: [] };
  }

  function parseStatement(lines, fileName) {
    const text = lines.join("\n");
    if (/Capital One 360|360 Checking/i.test(text) && /STATEMENT PERIOD/.test(text)) return parseCapOneBank(lines, text);
    if (/Credit Card \|[\s\S]*ending in \d{4}/.test(text) && /capitalone|Capital One/i.test(text)) return parseCapOneCard(lines, text);
    return parseGeneric(lines, text, fileName);
  }

  // ---------- categories
  const GROUPS = ["Food", "Shopping", "Subscriptions", "Health & personal care", "Car", "Entertainment", "Other spending", "Fixed bills", "Debt payments", "Travel", "Money in", "Not counted"];
  const CATS = {
    "Groceries - in store": "Food", "Groceries - delivery": "Food", "Groceries - water refill": "Food", "Snacks & convenience stores": "Food",
    "Dining - restaurants": "Food", "Dining - fast food & quick service": "Food", "Coffee & juice": "Food", "Dining - delivery apps": "Food", "Food while traveling": "Food",
    "Shopping - Amazon": "Shopping", "Shopping - clothing & resale": "Shopping", "Shopping - Target & general": "Shopping", "Home improvement": "Shopping", "Gifts": "Shopping", "Shipping & postage": "Shopping",
    "Apple (iCloud, apps)": "Subscriptions", "AI subscriptions": "Subscriptions", "Streaming & media": "Subscriptions", "Video games": "Subscriptions", "Software": "Subscriptions", "Credit monitoring": "Subscriptions",
    "Fitness": "Health & personal care", "Medical, vision & pharmacy": "Health & personal care", "Dry cleaning": "Health & personal care", "Massage & personal care": "Health & personal care", "Supplements": "Health & personal care",
    "Gas": "Car", "EV charging": "Car", "Parking & tolls": "Car",
    "Entertainment - movies": "Entertainment", "Entertainment - events & outings": "Entertainment",
    "Zelle & P2P sent": "Other spending", "Taxes": "Other spending", "Uncategorized": "Other spending",
    "Mortgage / rent": "Fixed bills", "HOA": "Fixed bills", "Car loan": "Fixed bills", "Car insurance": "Fixed bills", "Pet insurance": "Fixed bills", "Phone": "Fixed bills", "Internet": "Fixed bills",
    "Water": "Fixed bills", "Natural gas": "Fixed bills", "Electric": "Fixed bills", "Trash": "Fixed bills",
    "Capital One card payments": "Debt payments", "Discover card": "Debt payments", "Citi card": "Debt payments", "Chase card": "Debt payments", "Amex card": "Debt payments", "Macy's card": "Debt payments",
    "Synchrony card": "Debt payments", "Amazon store card": "Debt payments", "Personal loan": "Debt payments", "Afterpay": "Debt payments", "Klarna": "Debt payments", "Affirm": "Debt payments", "Card interest": "Debt payments",
    "Travel - hotels": "Travel", "Travel - flights & bag fees": "Travel", "Travel - rental cars": "Travel", "Travel - parking": "Travel", "Travel - rideshare": "Travel", "Travel - activities": "Travel",
    "Paycheck": "Money in", "Household transfers in": "Money in", "Zelle & P2P received": "Money in", "Refunds & other income": "Money in",
    "Transfer between own accounts": "Not counted", "Card payment received": "Not counted", "Interest earned": "Not counted",
  };
  // [category, regex] — first match wins. Applied to the uppercase description.
  const RULES = [
    ["Interest earned", /MONTHLY INTEREST PAID|INTEREST PAID/],
    ["Paycheck", /PAYROLL|DIRECT DEP|DIR DEP|ADV SALES|VIASAT INC/],
    ["Transfer between own accounts", /(DEPOSIT FROM|WITHDRAWAL TO) (360|BILLS ONLY|CHECKING|SAVINGS)|^CREDIT XXXX|WITHDRAWAL TO\s*$|^DEPOSIT FROM\s*$|ONLINE TRANSFER|TRANSFER (TO|FROM) (CHK|SAV|CHECKING|SAVINGS)|\bXFER\b/],
    ["Refunds & other income", /CASH BACK REWARD|CASH REDEMPTION|^CASHBACK\b|\bREFUND|\bREBATE/],
    ["Card payment received", /^(CAPITAL ONE )?MOBILE PYMT|PAYMENT THANK YOU|RETURNED MOBILE ACH|AUTOPAY PAYMENT - THANK|AUTOMATIC PAYMENT - THANK|ONLINE PAYMENT, THANK|^RETURNED PAYMENT/],
    ["Discover card", /DISCOVER/],
    ["Capital One card payments", /CAPITAL ONE (MOBILE PMT|ONLINE PMT|CRCARDPMT)|CAPITAL ONE AUTOPAY/],
    ["Citi card", /CITI (CARD|AUTOPAY)|CITICARD/],
    ["Chase card", /CHASE CREDIT CRD|PAYMENT TO CHASE CARD|CHASE CARD SERV/],
    ["Amex card", /AMEX EPAYMENT|AMERICAN EXPRESS/],
    ["Macy's card", /MACYS (ONLINE|RETRY|PMT)/],
    ["Synchrony card", /SYNCHRONY/],
    ["Amazon store card", /AMZ_STORECRD|AMAZON STORE CARD/],
    ["Personal loan", /UPGRADE INC|SOFI LOAN|LENDINGCLUB|BEST EGG|PROSPER/],
    ["Afterpay", /AFTERPAY/], ["Klarna", /KLARNA/], ["Affirm", /AFFIRM/],
    ["Card interest", /^INTEREST CHARGE|INTEREST CHARGE ON PURCHASES|INTEREST CHARGE:|INTEREST ADJ|INTEREST DEBIT ADJ/],
    ["Taxes", /IRS USATAXPYMT|IRS TAX|US TREASURY TAX|AZ DEPT OF REV|ARIZONA DEPT REV|FRANCHISE TAX/],
    ["Mortgage / rent", /VALON|MORTGAGE|MR COOPER|ROCKET MORT|RENT PAYMENT|APARTMENTS/],
    ["HOA", /HOMEOWNE|\bHOA\b/],
    ["Car loan", /AUTO LOAN|CAR LOAN|ECM LOAN|TESLA FINANCE|ALLY PAYMT/],
    ["Car insurance", /INSURANC|GEICO|PROGRESSIVE|STATE FARM|ALLSTATE/],
    ["Pet insurance", /NATIONWIDE PET|TRUPANION|LEMONADE PET|HEALTHY PAWS/],
    ["Water", /GLOBAL WATER|WATER RES|CITY OF .* WATER/],
    ["Natural gas", /SOUTHWEST GAS/],
    ["Electric", /\bSRP\b|\bAPS\b|ELECTRIC|EDISON/],
    ["Trash", /WASTE CONN|REPUBLIC SERVICES|WASTE MGMT/],
    ["Phone", /\bATT\b|AT&T|VERIZON|T-MOBILE|MINT MOBILE/],
    ["Internet", /COX COMM|XFINITY|COMCAST|CENTURYLINK|SPECTRUM/],
    ["Food while traveling", /F&B|F B NASHVILLE/],
    ["Travel - hotels", /MARRIOTT|WESTIN|ELEMENT |COURTYARD|RESIDENCE INN|HILTON|HYATT|HAMPTON INN|HOLIDAY INN|AIRBNB|VRBO|EXPEDIA/],
    ["Travel - flights & bag fees", /ALASKA A|ALASKA AIR|AMERICAN AIRLINES|DELTA AIR|SOUTHWES|UNITED AIR|JETBLUE|FRONTIER|SPIRIT AIR|WIFIONBOARD|INFLIGHT WIFI/],
    ["Travel - rental cars", /AVIS|NATIONAL CAR|HERTZ|ENTERPRISE RENT|BUDGET RENT|SIXT/],
    ["Travel - parking", /SKYHARBORPARKING|AIRPORT PARKING|METROPOLIS PARKING|IMPARK|LAZ PARKING|LAZGO|PARK HAPPY|PARKPLACE|LEGACY PARKING|SEATTLE METER/],
    ["Travel - rideshare", /\bUBER\b(?! \*?EATS)|\bLYFT\b/],
    ["Travel - activities", /MUSEUM/],
    ["Groceries - delivery", /INSTACART/],
    ["Groceries - water refill", /7PLUS WATER|WATER STORE|WATER & ICE/],
    ["Snacks & convenience stores", /7-ELEVEN|CIRCLE K|QUIKTRIP|THE NEW STAND|VENDING|DEVILS MARKET/],
    ["Groceries - in store", /SPROUTS|TRADER JOE|FRYS|FRY'S|WM SUPERCENTER|WALMART|BASHAS|PUBLIX|WHOLEFDS|WHOLE FOODS|SAFEWAY|ALBERTSONS|COSTCO|SAMS CLUB|KROGER|ALDI|CARNICERIA|FOOD CITY|SMITHS/],
    ["Dining - delivery apps", /DOORDASH|\bDD \*|^DD |GRUBHUB|UBER \*?EATS|POSTMATES/],
    ["Coffee & juice", /DUTCH ?BROS|STARBUCKS|COFFEE|CAFETAL|PEETS|ROAST|NEKTER|JUICE|JAVA|DRIP-THRU|BLACK ROCK/],
    ["Dining - fast food & quick service", /CULVERS|IN-N-OUT|FIVE GUYS|CHIPOTLE|PANERA|POTBELLY|JERSEY MIKES|CHICK-FIL-A|MCDONALD|COOK OUT|PORTILLO|SUPER CHIX|CAVA|TACO|GOSAN|POKE|DOUGHNUT|DONUT|PASTRIES|PROOF BREAD|CHOOLAAH|AJO ALS|DTA-PM|IKE S LOVE|STORYS|GREEN CORNER|CARTEL|SUBWAY|WENDY|BURGER|PIZZA|PIZZERIA|PANDA|JACK IN THE BOX|SONIC|RAISING CANE|WINGSTOP|IKEA .*REST|CHIPS|GRILL|BBQ/],
    ["Entertainment - events & outings", /PAINTBAR|CACTUS CORN|EVENTS|AMC BAR|TICKETMASTER|STUBHUB|ARIZONA STATE UNIVERSI/],
    ["Entertainment - movies", /\bAMC\b|HARKINS|CINEMARK|REGAL/],
    ["Dining - restaurants", /RESTAURANT|RISTORANTE|BISTRO|SUSHI|RAMEN|KITCHEN|CAFE|EGGSTASY|FLOWER CHILD|CHOPSHOP|SHABU|P\.F\.CHANG|MONELL|THE HORN|MATTS IN THE|BAROLO|ASSAGGIO|D VINE|CASA |CHEESERIE|^TST\*|^TST |^SQ \*?|^PY \*|DREAMLAND|RED MOUNTAIN|^WH /],
    ["Streaming & media", /NETFLIX|HULU|DISNEY|SPOTIFY|PRIME VIDEO|AMAZON PRIME|YOUTUBE|MAX\.COM|PEACOCK|PARAMOUNT/],
    ["Shopping - Amazon", /AMAZON|AMZN/],
    ["Shopping - clothing & resale", /OLD NAVY|NORDSTROM|MARSHALLS|TJ MAXX|ROSS STORES|POSHMARK|VINTED|TIKTOK|SHEIN|H&M|ZARA|GAP |MACY'S|MACYS\.COM|MEN'?S WEARHOUSE/],
    ["Home improvement", /HOME DEPOT|LOWE'S|LOWES|ACE HARDWARE/],
    ["Shopping - Target & general", /TARGET|DOLLAR TREE|DOLLAR GENERAL/],
    ["Gifts", /GIFT CARD/],
    ["Shipping & postage", /UPS STORE|USPS|FEDEX/],
    ["Video games", /PLAYSTATION|STEAMGAMES|XBOX|NINTENDO/],
    ["AI subscriptions", /OPENAI|ANTHROPIC|CHATGPT|CLAUDE/],
    ["Apple (iCloud, apps)", /APPLE\.COM|APPLE COM/],
    ["Software", /GOOGLE WORKSPACE|MICROSOFT|ADOBE|DROPBOX|ROCKET MONEY/],
    ["Credit monitoring", /EXPERIAN|CREDIT KARMA|TRANSUNION|EQUIFAX/],
    ["Fitness", /PLANET FITNESS|PERSPIRE|GYM|FITNESS|YOGA|PELOTON/],
    ["Medical, vision & pharmacy", /BANNER|VISIONWORKS|WALGREENS|CVS|PHARMACY|DENTAL|MEDICAL|CLINIC|HEALTH/],
    ["Dry cleaning", /CLEANER/],
    ["Massage & personal care", /MASSAGE|SALON|BARBER|NAIL|SPA\b/],
    ["Supplements", /SOUL FOOD CULTURES|GNC|VITAMIN/],
    ["EV charging", /SUPERCHARGER|CHARGEPOINT|ELECTRIFY/],
    ["Gas", /CHEVRON|SHELL OIL|\bBP\b|EXXON|MOBIL|CIRCLE K FUEL|ARCO|VALERO|QT \d|PHILLIPS 66|MAVERIK/],
    ["Zelle & P2P received", /ZELLE MONEY RECEIVED|ZELLE (PAYMENT|TRANSFER) FROM|VENMO CASHOUT|CASH APP.*RECEIVED/],
    ["Zelle & P2P sent", /ZELLE MONEY SENT|ZELLE (PAYMENT|TRANSFER) TO|VENMO|CASH APP\*|PAYPAL \*/],
  ];

  function stateOf(desc) { const m = desc.toUpperCase().replace(/\s+\d{1,2}\/\d{1,2}\s*$/, "").match(/\b([A-Z]{2})\s*$/); return m && STATES.has(m[1]) ? m[1] : null; }
  function merchantKey(desc) {
    return desc.toUpperCase()
      .replace(/^((DIGITAL|DEBIT) )?CARD PURCHASE - |^ZELLE MONEY (SENT TO|RECEIVED FROM) |^WITHDRAWAL (FROM|TO) |^DEPOSIT FROM |^ELECTRONIC PAYMENT TO |^(SQ|TST|PY|IC|DD|SP|WH)\s*\*\s*/, "")
      .replace(/[#*]/g, " ").replace(/\b[A-Z]*\d[\w-]*\b/g, " ").replace(/\s+/g, " ").trim().split(" ").slice(0, 3).join(" ");
  }
  function cleanDesc(desc) { return desc.replace(/^(Digital|Debit) Card Purchase - /i, "").replace(/^Card Purchase - /i, "").trim(); }

  // Categorize all transactions. ctx: {household: [names], userRules: [{key, category}], overrides: {txnId: category}}
  function categorizeAll(txns, ctx) {
    ctx = ctx || {};
    const hh = (ctx.household || []).map((n) => n.toUpperCase().split(/\s+/).filter((w) => w.length > 1));
    const isHH = (u) => hh.some((parts) => parts.length && parts.every((p) => u.includes(p)) || (parts.length >= 2 && u.includes(parts[0]) && u.includes(parts[parts.length - 1])));
    const rules = ctx.userRules || [];
    for (const t of txns) {
      const u = cleanDesc(t.desc).toUpperCase();
      let cat = null, why = "rule";
      const ur = rules.find((r) => merchantKey(t.desc) === r.key);
      if (ur) { cat = ur.category; why = "your rule"; }
      if (!cat && /ZELLE MONEY (SENT TO|RECEIVED FROM)/.test(u) && isHH(u.replace(/ZELLE MONEY (SENT TO|RECEIVED FROM)/, ""))) cat = "Household transfers in";
      if (!cat) for (const [c, re] of RULES) if (re.test(u)) { cat = c; break; }
      if (cat === "Card payment received" && t.amount < 0 && t.accountType !== "credit") cat = "Capital One card payments";
      if (cat === "Transfer between own accounts" && t.accountType === "credit") cat = "Uncategorized";
      if (!cat) cat = t.amount > 0 && !ctx.noIncomeFallback ? "Refunds & other income" : "Uncategorized";
      if (t.accountType === "credit" && t.amount > 0 && CATS[cat] !== "Not counted" && cat !== "Card payment received") { /* refund on a card: keep the merchant's category so it nets out */ }
      t.autoCategory = cat; t.why = why;
    }
    // dining while traveling: out-of-home-state dining within 7 days of a travel charge in the same state
    const home = ctx.homeState || guessHomeState(txns);
    const travel = txns.filter((t) => /hotels|rental cars|parking|activities/.test(t.autoCategory)).map((t) => ({ d: dayNum(t.date), s: stateOf(t.desc) }));
    for (const t of txns) {
      if (CATS[t.autoCategory] === "Food" && /^(Dining|Coffee|Snacks|Groceries - in)/.test(t.autoCategory) && t.why !== "your rule") {
        const s = stateOf(t.desc); if (!s || s === home) continue;
        const d = dayNum(t.date);
        if (travel.some((x) => (x.s === s || (!x.s && ctx.statelessTrips)) && Math.abs(x.d - d) <= 7)) t.autoCategory = "Food while traveling";
      }
    }
    for (const t of txns) t.category = (ctx.overrides && ctx.overrides[t.id]) || t.autoCategory;
    return home;
  }
  function guessHomeState(txns) {
    const c = {}; for (const t of txns) { const s = stateOf(t.desc); if (s && t.amount < 0) c[s] = (c[s] || 0) + 1; }
    delete c.WA; delete c.CA;  // online merchants bill from WA/CA constantly
    return Object.entries(c).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  }

  // ---------- merge parsed files into a dataset (dedupe identical statements)
  function buildDataset(files) {
    const seen = new Set(), accounts = {}, txns = [], log = [], holders = new Set(), debts = [];
    for (const f of files) {
      const sig = f.parsed.accounts.map((a) => `${a.key}|${a.period && a.period.start}|${a.period && a.period.end}|${a.txns.length}|${round2(a.txns.reduce((s, t) => s + t.amount, 0))}`).join(";");
      if (seen.has(sig)) { log.push({ name: f.name, status: "duplicate", note: "Same statement as a file already loaded, skipped" }); continue; }
      seen.add(sig);
      (f.parsed.holders || []).forEach((h) => holders.add(h.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase())));
      let n = 0; const recon = [];
      for (const a of f.parsed.accounts) {
        const A = accounts[a.key] || (accounts[a.key] = { key: a.key, name: a.name, last4: a.last4, type: a.type, institution: f.parsed.institution, periods: [], latest: null });
        if (/^360 (Checking|Savings)$/.test(A.name) && !/^360 (Checking|Savings)$/.test(a.name)) A.name = a.name;
        if (a.period) A.periods.push(a.period);
        if (a.closing != null && (!A.latest || a.period.end > A.latest.date)) A.latest = { date: a.period.end, balance: a.closing };
        if (a.meta && (!A.meta || a.period.end > A.meta.asOf)) A.meta = Object.assign({ asOf: a.period.end }, a.meta);
        const sum = round2(a.txns.reduce((s, t) => s + t.amount, 0));
        if (a.opening != null && a.closing != null) recon.push({ account: a.name, ok: Math.abs(round2(a.opening + sum) - a.closing) < 0.015, opening: a.opening, closing: a.closing, net: sum });
        a.txns.forEach((t, i) => { txns.push({ id: `${hashStr(sig)}-${a.key}-${i}`, date: t.date, desc: t.desc, merchant: cleanDesc(t.desc), amount: round2(t.amount), account: a.key, accountType: a.type, who: t.who || "", file: f.name, needsReview: !!a.needsReview }); n++; });
      }
      const per = f.parsed.period;
      log.push({ name: f.name, status: "ok", kind: f.parsed.kind, institution: f.parsed.institution, period: per, count: n, recon, accounts: f.parsed.accounts.map((a) => a.name), keys: f.parsed.accounts.map((a) => a.key) });
    }
    // coverage (days) per account = union of statement periods
    for (const A of Object.values(accounts)) {
      const days = new Set();
      for (const p of A.periods) for (let d = dayNum(p.start); d <= dayNum(p.end); d++) days.add(d);
      A.days = days.size; A.weeks = days.size / 7;
      const sorted = [...days].sort((a, b) => a - b);
      A.gaps = []; for (let i = 1; i < sorted.length; i++) if (sorted[i] - sorted[i - 1] > 1) A.gaps.push({ from: isoFromDay(sorted[i - 1] + 1), to: isoFromDay(sorted[i] - 1) });
      A.first = sorted.length ? isoFromDay(sorted[0]) : null; A.last = sorted.length ? isoFromDay(sorted[sorted.length - 1]) : null;
      if (A.type === "credit" && A.meta) debts.push({ id: "debt-" + A.key, name: A.name, last4: A.last4, closeDay: (A.meta.closeDate || A.meta.asOf) ? +(A.meta.closeDate || A.meta.asOf).slice(8) : null, dueDay: A.meta.dueDate ? +A.meta.dueDate.slice(8) : null, balance: A.meta.newBalance, apr: A.meta.apr, minPayment: A.meta.minPayment, limit: A.meta.creditLimit || null, source: `statement ${A.meta.asOf}` });
    }
    txns.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    return { accounts, txns, log, holders: [...holders], debts };
  }

  // ---------- summary: per-week averages per category, each account scaled by its own coverage
  function summarize(ds, opts) {
    opts = opts || {};
    const groupOf = (cat) => opts.travelReimbursed && (CATS[cat] === "Travel" || cat === "Food while traveling") ? "Reimbursed travel" : CATS[cat] || "Other spending";
    const byCat = {};
    for (const t of ds.txns) {
      const A = ds.accounts[t.account]; if (!A || !A.weeks) continue;
      const c = byCat[t.category] || (byCat[t.category] = { category: t.category, group: groupOf(t.category), total: 0, weekly: 0, count: 0 });
      c.total += t.amount; c.weekly += t.amount / A.weeks; c.count++;
    }
    const cats = Object.values(byCat).map((c) => {
      const sign = c.group === "Money in" ? 1 : -1;
      return Object.assign(c, { total: round2(sign * c.total), weekly: sign * c.weekly, monthly: sign * c.weekly * 52 / 12 });
    });
    const groups = {};
    for (const c of cats) { const g = groups[c.group] || (groups[c.group] = { group: c.group, weekly: 0, monthly: 0, total: 0, cats: [] }); g.weekly += c.weekly; g.monthly += c.monthly; g.total += c.total; g.cats.push(c); }
    for (const g of Object.values(groups)) g.cats.sort((a, b) => b.weekly - a.weekly);
    return { cats, groups };
  }

  // ---------- projection
  // plan: {income, spending:[{category, monthly}], debts:[{name,balance,apr,minPayment}], goals:[{name,target,saved,by}], strategy:'avalanche'|'snowball', debtShare:0..1, startSavings, startMonth:'YYYY-MM'}
  function coveredMonths(d) { const o = {}; for (const p of d.payments || []) { const ym = (p.date || "").slice(0, 7); if (!ym) continue; const x = o[ym] || (o[ym] = { amount: 0, interest: 0 }); x.amount += +p.amount || 0; x.interest += +p.interest || 0; } return o; }
  function debtType(d) { return d.type === "loan" || d.type === "card" ? d.type : +d.limit > 0 ? "card" : "loan"; }
  function project(plan, opts) {
    opts = opts || {};
    const minOnly = !!opts.minimumsOnly;
    const debts = plan.debts.filter((d) => d.balance > 0).map((d) => ({ id: d.id, name: d.name, bal: +d.balance, apr: +(d.apr || 0) / 100, min: Math.max(+d.minPayment || 0, 0), limit: Math.max(+d.limit || 0, 0), months: +d.months || +plan.targetMonths || 0, start: +d.balance, ppm: d.pct != null && d.pct !== "" ? +d.pct : (+d.months || +plan.targetMonths) ? (+d.limit > 0 ? +d.balance / +d.limit : 1) / (+d.months || +plan.targetMonths) : 0, paidMonth: null, interest: 0, pay: 0, int: 0, extra: Math.max(0, +d.extra || 0), paid: 0, loan: debtType(d) === "loan", rolled: 0, covered: coveredMonths(d) }));
    const finish = plan.pctMode === "target";   // finish on target: balance ÷ months left, so each card ends on its target month
    const method = plan.strategy === "principal" && !minOnly;   // utilization ÷ target months = % of limit per month; payment = that amount + interest
    const goals = plan.goals.filter((g) => g.target > 0).map((g) => ({ name: g.name, target: +g.target, saved: +(g.saved || 0), by: g.by || null, reachedMonth: null }));
    const spend = plan.spending.reduce((s, c) => s + (+c.monthly || 0), 0);
    let free = +(plan.startSavings || 0);    // savings not assigned to a goal
    const [sy, sm] = (plan.startMonth || "2027-01").split("-").map(Number);
    const months = []; let totalInterest = 0, shortfall = 0, debtFree = debts.length ? null : 0;
    const base = plan.strategy === "snowball" ? (a, b) => a.bal - b.bal : (a, b) => b.apr - a.apr || a.bal - b.bal;
    const order = () => debts.filter((d) => d.bal > 0.005).sort((a, b) => (b.id === plan.focus) - (a.id === plan.focus) || base(a, b));
    const rollBase = plan.rollOrder === "small" ? (a, b) => a.bal - b.bal : (a, b) => b.apr - a.apr || a.bal - b.bal;
    const rollOrder = () => debts.filter((d) => d.bal > 0.005).sort((a, b) => (b.id === plan.focus) - (a.id === plan.focus) || a.loan - b.loan || rollBase(a, b));   // focus first, then cards, then loans
    let budget = 0;
    for (let i = 0; i < 600; i++) {
      const label = `${sy + Math.floor((sm - 1 + i) / 12)}-${pad2(((sm - 1 + i) % 12) + 1)}`;
      let cash = (+plan.income || 0) - spend;
      // interest + minimums
      for (const d of debts) {
        d.pay = 0; d.int = 0; d.before = 0; d.rolled = 0;
        const cov = d.covered[label];
        if (cov) { d.before = d.bal + Math.max(0, cov.amount - cov.interest); }
        else if (d.bal <= 0.005) continue;
        const before = d.bal; if (!cov) d.before = before;
        if (cov) { d.int = cov.interest; d.interest += cov.interest; totalInterest += cov.interest; d.pay = cov.amount; d.paid += cov.amount; cash -= cov.amount; continue; }   // already paid this month: the balance already reflects it
        const int = d.bal * d.apr / 12; d.bal += int; d.interest += int; totalInterest += int; d.int = int;
        let due = d.loan ? (d.min > 0 ? Math.max(d.min, int + 1) : int + d.bal * 0.02) : Math.max(d.min, int + d.bal * 0.01, 25);   // card minimums: at least interest + 1% of balance; loans: their fixed payment
        if (method && d.months > 0 && !d.loan) due = Math.max(d.min, 25, int + (finish ? before / Math.max(1, d.months - i) : d.ppm * before));
        if (!minOnly) due += d.extra;   // what-if: extra on top of this card's payment   // ppm = utilization ÷ months (set at the start); payment = ppm × current balance + interest
        const pay = Math.min(due, d.bal); d.bal -= pay; cash -= pay; d.pay = pay; d.paid += pay;
      }
      // rollover: the monthly debt budget stays at month 1's total, so money freed as payments shrink (or as debts finish) goes to the next debt in line
      const rollOn = method && plan.rollover !== false;
      if (rollOn) {
        const paidNow = debts.reduce((s, d) => s + d.pay, 0);
        if (i === 0) budget = Math.max(paidNow, +plan.debtBudget || 0) + Math.max(0, +plan.rollExtra || 0);   // a locked budget (set at the first recorded payment) never shrinks
        let roll = Math.max(0, budget - paidNow);
        if (roll > 0.005) { for (const d of rollOrder()) { const p = Math.min(roll, d.bal); d.bal -= p; d.pay += p; d.paid += p; d.rolled = p; roll -= p; cash -= p; if (roll <= 0.005) break; } }
      }
      // extra toward debt
      const active = order();
      if (!minOnly && !method && active.length && cash > 0) {
        let extra = cash * (plan.debtShare == null ? 1 : plan.debtShare); cash -= extra;
        for (const d of active) { const p = Math.min(extra, d.bal); d.bal -= p; d.pay += p; d.paid += p; extra -= p; if (extra <= 0) break; }
        cash += extra;   // leftover once everything is paid
      }
      for (const d of debts) if (d.bal <= 0.005 && d.paidMonth === null) { d.bal = 0; d.paidMonth = label; }
      if (debtFree === null && debts.every((d) => d.bal <= 0)) debtFree = i + 1;
      // savings: goals in order, then free savings
      if (cash < 0) { shortfall += -cash; free += cash; }
      else {
        let c = cash;
        for (const g of goals) { if (g.saved >= g.target) continue; const p = Math.min(c, g.target - g.saved); g.saved += p; c -= p; if (c <= 0) break; }
        free += c;
      }
      for (const g of goals) if (g.saved >= g.target - 0.005 && !g.reachedMonth) g.reachedMonth = label;
      months.push({ label, debt: debts.reduce((s, d) => s + d.bal, 0), saved: goals.reduce((s, g) => s + g.saved, 0) + free, perDebt: debts.map((d) => d.bal), pays: debts.map((d) => d.pay), ints: debts.map((d) => d.int), rolled: debts.map((d) => d.rolled), starts: debts.map((d) => d.before) });
      const doneDebts = debts.every((d) => d.bal <= 0), doneGoals = goals.every((g) => g.reachedMonth);
      if (doneDebts && doneGoals && i >= 11) break;
      if (i > 360 && doneDebts) break;
    }
    const monthlyMins = debts.reduce((s, d) => s + d.min, 0);
    return {
      start: { label: `${sm === 1 ? sy - 1 : sy}-${pad2(sm === 1 ? 12 : sm - 1)}`, debt: plan.debts.filter((d) => d.balance > 0).reduce((s, d) => s + +d.balance, 0), saved: +(plan.startSavings || 0) + plan.goals.reduce((s, g) => s + (+g.saved || 0), 0) },
      months, totalInterest, debtFreeMonths: debtFree, debtFreeLabel: debtFree ? months[debtFree - 1]?.label : null,
      debtNames: debts.map((d) => d.name), debtIds: debts.map((d) => d.id), debtPpm: debts.map((d) => d.ppm), debtLimits: debts.map((d) => d.limit), debtMins: debts.map((d) => d.min), debtTargets: debts.map((d) => d.months > 0 && plan.strategy === "principal" && !d.loan ? `${sy + Math.floor((sm - 2 + d.months) / 12)}-${pad2(((sm - 2 + d.months) % 12) + 1)}` : null), debtMonths: debts.map((d) => d.months), debtLoan: debts.map((d) => d.loan), debtBudget: budget,
      debts: debts.map((d) => ({ id: d.id, name: d.name, paidMonth: d.paidMonth, interest: d.interest, paid: d.paid, neverPaid: d.paidMonth === null })),
      goals: goals.map((g) => ({ name: g.name, target: g.target, by: g.by, reachedMonth: g.reachedMonth, onTrack: !g.by || (g.reachedMonth && g.reachedMonth <= g.by.slice(0, 7)) })),
      monthlySurplus: (+plan.income || 0) - spend - monthlyMins, spend, monthlyMins, shortfall,
    };
  }

  const API = { itemsToLines, parseStatement, parseCSV, buildDataset, categorizeAll, summarize, project, debtType, CATS, GROUPS, RULES, merchantKey, cleanDesc, hashStr, stateOf, dayNum };
  if (typeof module !== "undefined" && module.exports) module.exports = API; else root.SP = API;
})(typeof window !== "undefined" ? window : globalThis);
