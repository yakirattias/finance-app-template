// Pulls recent transactions from Israeli credit-card / bank sites and merges them into data/budget.json.
// Runs in GitHub Actions — in your own repo, or as the shared engine called from each user's data repo.
// Credentials come only from that repo's secrets (see accounts.mjs).
import { readFile, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { createScraper, SCRAPERS } from "israeli-bank-scrapers";
import { toAppTxns, mergeBankTxns } from "./merge.mjs";
import { readAccounts, pickAccounts } from "./accounts.mjs";

const DATA = process.env.DATA_FILE || new URL("../data/budget.json", import.meta.url);
const SCRAPED = process.env.SCRAPED_FILE || "/tmp/scraped.json";
const APPLY_ONLY = process.argv.includes("--apply-only");
const DAYS_BACK = Number(process.env.SYNC_DAYS_BACK || 60);
const SCHEDULED = process.env.GITHUB_EVENT_NAME === "schedule";

const { accounts, problems } = readAccounts(process.env, SCRAPERS || {});
const ACTIVE = pickAccounts(accounts, process.env.SYNC_PROVIDERS || "all");

const israelNow = () => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(new Date()).map((p) => [p.type, p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
};

async function main() {
  const data = JSON.parse(await readFile(DATA, "utf8"));
  data.bankSync ??= {};
  const now = israelNow();

  // The schedule fires several times a day (GitHub often runs it hours late). Before 09:00 Israel time it waits;
  // after a successful run it skips the rest of the day; after a failure the next slot tries again, up to 3 tries a day
  // (more failed logins could make the card company lock the account).
  const fails = data.bankSync.scheduledFails?.day === now.day ? data.bankSync.scheduledFails.n : 0;
  if (!APPLY_ONLY && SCHEDULED && (now.hour < 9 || data.bankSync.lastScheduledDay === now.day || fails >= 3)) {
    console.log(`Skipping scheduled run (Israel ${now.day} ${now.hour}:00${fails >= 3 ? ", 3 failed tries today" : ""}).`);
    return;
  }
  // a fresh repo with no cards connected yet: nothing to do, and not an error (no failure emails)
  if (!APPLY_ONLY && !ACTIVE.length && !problems.length) { console.log("No accounts connected yet — connect them in the app: הגדרות ← חיבור כרטיסים ובנקים."); return; }

  let scraped;
  if (APPLY_ONLY) {
    scraped = JSON.parse(await readFile(SCRAPED, "utf8"));
  } else {
    const startDate = new Date(Date.now() - DAYS_BACK * 86400000);
    // configuration problems are reported per account, so the app can say exactly what to fix
    scraped = problems.map((p) => ({ provider: p.key, name: p.name, ok: false, error: p.error }));
    for (const p of ACTIVE) for (let attempt = 1; attempt <= 2; attempt++) {
      console.log(`Scraping ${p.key} since ${startDate.toISOString().slice(0, 10)}${attempt > 1 ? ` (try ${attempt})` : ""}…`);
      const scraper = createScraper({
        companyId: p.company,
        startDate,
        combineInstallments: false,
        showBrowser: false,
        timeout: 120000,
        args: ["--no-sandbox", "--disable-setuid-sandbox"],
      });
      let result;
      try {
        const res = await scraper.scrape(p.credentials);
        if (!res.success) {
          console.error(`${p.key} failed: ${res.errorType} ${res.errorMessage || ""}`);
          // keep the scraper's message (no credentials in it) so the app can show why it failed
          const msg = String(res.errorMessage || "").replace(/\s+/g, " ").slice(0, 300);
          result = { provider: p.key, name: p.name, ok: false, error: [res.errorType || "UNKNOWN", msg].filter(Boolean).join(": ") };
        } else {
          result = { provider: p.key, name: p.name, ok: true, txns: toAppTxns(res.accounts, p.key) };
        }
      } catch (e) {
        console.error(`${p.key} crashed: ${e.message}`);
        result = { provider: p.key, name: p.name, ok: false, error: e.message.slice(0, 200) };
      }
      // sites often block or time out once and then let us in: one more try after a pause, unless the problem is the login itself
      const loginProblem = /INVALID_PASSWORD|CHANGE_PASSWORD|ACCOUNT_BLOCKED|TWO_FACTOR|OTP/i.test(result.error || "");
      if (result.ok || loginProblem || attempt === 2) { scraped.push({ ...result, tries: attempt }); break; }
      console.log(`${p.key}: waiting a minute before trying again…`);
      await new Promise((r) => setTimeout(r, 60000));
    }
    // kept so the merge can be re-applied on top of a newer data file if the push races an app edit
    await writeFile(SCRAPED, JSON.stringify(scraped));
  }

  const results = scraped.map((r) => {
    if (!r.ok) return { provider: r.provider, name: r.name, ok: false, error: r.error };
    const added = mergeBankTxns(data, r.txns, () => randomBytes(5).toString("hex"));
    console.log(`${r.provider}: ${r.txns.length} transactions scraped, ${added} new.`);
    return { provider: r.provider, name: r.name, ok: true, scraped: r.txns.length, added };
  });

  // keep the latest result per source, so syncing only the bank doesn't hide Cal's status
  const ranAt = new Date().toISOString();
  const prev = (data.bankSync.lastResults || []).filter((r) => !results.some((x) => x.provider === r.provider));
  data.bankSync = {
    ...data.bankSync,
    lastRun: ranAt,
    lastResults: [...prev, ...results.map((r) => ({ ...r, at: ranAt, trigger: SCHEDULED ? "schedule" : "manual" }))],
    // a scheduled day counts as done only once something worked; failures leave room for the next slot
    ...(SCHEDULED && !APPLY_ONLY && results.some((r) => r.ok) ? { lastScheduledDay: now.day } : {}),
    ...(SCHEDULED && !APPLY_ONLY && !results.some((r) => r.ok) ? { scheduledFails: { day: now.day, n: fails + 1 } } : {}),
  };
  data.updatedAt = new Date().toISOString();
  await writeFile(DATA, JSON.stringify(data, null, 2) + "\n");

  const added = results.reduce((a, r) => a + (r.added || 0), 0);
  console.log(`Done. ${added} new transactions.`);
  // a red run in GitHub when nothing worked; the re-apply step must not fail, or the error would never be saved
  if (!APPLY_ONLY && results.length && results.every((r) => !r.ok)) process.exitCode = 1;
}

main().catch((e) => { console.error(e); process.exit(1); });
