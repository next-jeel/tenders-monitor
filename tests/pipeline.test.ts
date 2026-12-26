import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { parseCliArgs, settingsFromArgs } from "../src/cli.js";
import { csvSafeValue, writeCsv } from "../src/csv.js";
import { DedupStore } from "../src/dedup.js";
import { PROJECT_ROOT, type RuntimeSettings, type ScraperRunStats, type Tender, type TenderRow } from "../src/models.js";
import { cleanTitle, executeRun, executeTelegramTest, partitionTenders, runScrapers } from "../src/pipeline.js";
import { BaseScraper } from "../src/scrapers/base.js";

function evTender(ref: string, overrides: Partial<Tender> = {}): Tender {
  return {
    site: "Etimad",
    title: "توريد وتركيب شواحن سيارات كهربائية",
    refNumber: ref,
    publishDate: null,
    closeDate: null,
    publishDateRaw: "",
    closeDateRaw: "",
    link: `https://tenders.etimad.sa/x?${ref}`,
    description: "",
    rawData: {},
    ...overrides,
  };
}

describe("CLI settings and workflow schedule", () => {
  it("applies CLI overrides and env vars and rejects unknown scraper names", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-settings-"));
    try {
      const args = parseCliArgs(["--output-dir", tmpDir, "--disable-scraper", "Etimad,TenderSA", "--no-telegram"]);
      const settings = settingsFromArgs(args, {
        TENDER_RUN_WINDOW_HOURS: "24",
        TENDER_CLOSE_WINDOW_DAYS: "14",
      });

      assert.equal(settings.outputDir, path.resolve(tmpDir));
      assert.equal(settings.seenDbPath, path.join(path.resolve(tmpDir), "seen_tenders.db"));
      assert.equal(settings.runWindowHours, 24);
      assert.equal(settings.closeWindowDays, 14);
      assert.deepEqual([...settings.disabledScrapers].sort(), ["Etimad", "TenderSA"]);
      assert.equal(settings.telegramEnabled, false);

      assert.throws(
        () => settingsFromArgs(parseCliArgs(["--disable-scraper", "NoSuchScraper"]), {}),
        /unknown disabled scraper/,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps daily-monitor.yml cron off top-of-hour", () => {
    const workflow = fs.readFileSync(path.join(PROJECT_ROOT, ".github", "workflows", "daily-monitor.yml"), "utf8");
    assert.ok(workflow.includes('cron: "17 4 * * *"'));
    assert.ok(workflow.includes('cron: "17 9 * * *"'));
    assert.ok(workflow.includes('cron: "17 14 * * *"'));
  });
});

describe("pipeline filtering, CSV, concurrency, and execution lifecycle", () => {
  it("keeps unreadable/missing dates, keeps open/today-closing tenders until 23:59:59 KSA, and drops closed/old/future tenders", () => {
    const now = new Date("2026-12-18T20:59:58Z"); // 23:59:58 KSA on 2026-12-18
    const todayMidnightKsa = new Date("2026-12-17T21:00:00Z"); // 2026-12-18 00:00 KSA

    const tenders: Tender[] = [
      evTender("unreadable", { publishDateRaw: "04/05/2026", closeDate: new Date(now.getTime() + 7 * 86400_000) }),
      evTender("missing"),
      evTender("today-open", { publishDate: new Date(now.getTime() - 3 * 86400_000), closeDate: todayMidnightKsa }),
      evTender("closed", {
        publishDate: new Date(now.getTime() - 5 * 86400_000),
        closeDate: new Date(now.getTime() - 25 * 3600_000),
      }),
      evTender("old", {
        publishDate: new Date(now.getTime() - 45 * 86400_000),
        closeDate: new Date(now.getTime() + 5 * 86400_000),
      }),
      evTender("future-pub", {
        publishDate: new Date(now.getTime() + 48 * 3600_000),
      }),
    ];

    const { matched, diagnostics } = partitionTenders(tenders, { useDedup: false, now });
    assert.deepEqual(
      matched.map((m) => m.refNumber),
      ["unreadable", "missing", "today-open"],
    );
    assert.equal(diagnostics.rejectCounts.get("Etimad")?.get("already_closed"), 1);
    assert.equal(diagnostics.rejectCounts.get("Etimad")?.get("publish_window"), 1);
    assert.equal(diagnostics.rejectCounts.get("Etimad")?.get("future_publish_date"), 1);

    // Two seconds later (2026-12-19 00:00:00 KSA), todayMidnightKsa is now closed.
    const nextDayKsa = new Date("2026-12-18T21:00:00Z");
    const afterMidnight = partitionTenders(
      [evTender("today-closed", { publishDate: new Date(now.getTime() - 3 * 86400_000), closeDate: todayMidnightKsa })],
      { useDedup: false, now: nextDayKsa },
    );
    assert.equal(afterMidnight.matched.length, 0);
    assert.equal(afterMidnight.diagnostics.rejectCounts.get("Etimad")?.get("already_closed"), 1);
  });

  it("neutralizes all CSV formula injection prefixes (=, +, -, @, tab, CR, with or without leading whitespace) and preserves master CSV", () => {
    const dangerousInputs = [
      "=CMD|' /C calc'!A0",
      "+2+3",
      "-1+1",
      "@SUM(A1:A2)",
      "\t=1+1",
      "\tplain-tab",
      "\r=1+1",
      "\rplain-cr",
      "   =HYPERLINK(\"http://evil\")",
      "  +1+2",
      "  -1+2",
      "  @SUM(1,2)",
      "  \t=CMD()",
      "  \tleading-space-tab",
      "\n=1+1",
    ];
    for (const raw of dangerousInputs) {
      const safe = csvSafeValue(raw);
      assert.equal(safe, `'${raw}`, `Expected formula prefix neutralization for ${JSON.stringify(raw)}`);
    }
    assert.equal(csvSafeValue("Normal EV charger title"), "Normal EV charger title");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "csv-test-"));
    try {
      const row: TenderRow = {
        site: "Etimad",
        title: '  =EV "charging", station',
        refNumber: "\tETM-003",
        publishDate: "2026-04-05",
        closeDate: "2026-04-10",
        daysLeft: 5,
        link: "https://tenders.etimad.sa/x",
        companyMatch: "Climatech",
        matchedKeywords: "charging station",
        description: "@SUM(1,2)\r\nnext line",
        dedupTitle: '  =EV "charging", station',
        dedupRefNumber: "\tETM-003",
      };

      writeCsv([row], "2026-04-05", tmpDir);
      const daily = fs.readFileSync(path.join(tmpDir, "tenders_2026-04-05.csv"), "utf8");
      const master = fs.readFileSync(path.join(tmpDir, "all_tenders.csv"), "utf8");
      assert.equal(daily.startsWith("\uFEFF"), true);
      assert.ok(daily.includes(`"'  =EV ""charging"", station"`));
      assert.ok(daily.includes("'\tETM-003"));
      assert.ok(daily.includes(`"'@SUM(1,2)\r\nnext line"`));
      assert.equal(master, daily);

      writeCsv([], "2026-04-05", tmpDir);
      assert.equal(fs.readFileSync(path.join(tmpDir, "tenders_2026-04-05.csv"), "utf8").trim().split("\n").length, 1);
      assert.ok(fs.readFileSync(path.join(tmpDir, "all_tenders.csv"), "utf8").includes("'\tETM-003"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("runs scrapers concurrently, isolates errors/timeouts, flags silent 0-row scrapers, and preserves deterministic order", async () => {
    class SlowOk extends BaseScraper {
      readonly siteName = "SlowOk";
      readonly baseUrl = "https://slow.test";
      readonly allowedHosts = ["slow.test"];
      async scrape() {
        await new Promise((r) => setTimeout(r, 80));
        return [evTender("S-1", { site: "SlowOk" })];
      }
    }
    class FastOk extends BaseScraper {
      readonly siteName = "FastOk";
      readonly baseUrl = "https://fast.test";
      readonly allowedHosts = ["fast.test"];
      async scrape() {
        await new Promise((r) => setTimeout(r, 80));
        return [evTender("F-1", { site: "FastOk" })];
      }
    }
    class SilentEmpty extends BaseScraper {
      readonly siteName = "SilentEmpty";
      readonly baseUrl = "https://empty.test";
      readonly allowedHosts = ["empty.test"];
      async scrape() {
        return [];
      }
    }
    class Crash extends BaseScraper {
      readonly siteName = "Crash";
      readonly baseUrl = "https://crash.test";
      readonly allowedHosts = ["crash.test"];
      async scrape(): Promise<Tender[]> {
        throw new Error("boom");
      }
    }
    class Handled extends BaseScraper {
      readonly siteName = "Handled";
      readonly baseUrl = "https://handled.test";
      readonly allowedHosts = ["handled.test"];
      async scrape() {
        this.recordRunError("Upstream 503");
        return [];
      }
    }
    class Hung extends BaseScraper {
      readonly siteName = "Hung";
      readonly baseUrl = "https://hung.test";
      readonly allowedHosts = ["hung.test"];
      async scrape() {
        await new Promise((r) => setTimeout(r, 5000).unref());
        return [];
      }
    }

    const started = performance.now();
    const { tenders, stats } = await runScrapers(
      [new SlowOk(), new SilentEmpty(), new Crash(), new Handled(), new Hung(), new FastOk()],
      { timeoutMs: 140 },
    );
    const elapsed = performance.now() - started;

    assert.deepEqual(
      tenders.map((t) => t.site),
      ["SlowOk", "FastOk"],
    );
    assert.deepEqual(
      stats.map((s) => s.site),
      ["SlowOk", "SilentEmpty", "Crash", "Handled", "Hung", "FastOk"],
    );
    assert.equal(stats[1]!.fatal, false);
    assert.ok(stats[1]!.error.includes("returned no tenders"));
    assert.equal(stats[2]!.fatal, true);
    assert.equal(stats[3]!.fatal, false);
    assert.ok(stats[3]!.error.includes("Upstream 503"));
    assert.equal(stats[4]!.fatal, true);
    assert.ok(stats[4]!.error.includes("timed out"));
    assert.ok(elapsed < 260, `Expected concurrent execution <260ms, got ${elapsed}ms`);
  });

  it("skips Telegram when matched === 0, defers markSeen on Telegram failure, respects dryRun, and marks raw title after Telegram success", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "exec-run-"));
    try {
      const dbPath = path.join(tmpDir, "seen_tenders.db");
      const tender = evTender("RAW-1", { title: "=EV charging station rollout" });
      const fakeRunner = async () => ({
        tenders: [tender],
        stats: [{ site: "Etimad", rawCount: 1, elapsedSeconds: 0.1, error: "", fatal: false, disabled: false } satisfies ScraperRunStats],
      });

      const settings: RuntimeSettings = {
        outputDir: tmpDir,
        seenDbPath: dbPath,
        logLevel: "ERROR",
        runWindowHours: 720,
        closeWindowDays: 365,
        disabledScrapers: new Set(),
        telegramEnabled: true,
        dryRun: false,
        feedPath: null,
      };

      // 0 matched tenders -> telegramSender must NOT be called
      let calledOnZero = false;
      const zeroSummary = await executeRun(settings, {
        scraperRunner: async () => ({
          tenders: [evTender("NON-EV", { title: "Office furniture cleaning" })],
          stats: [{ site: "Etimad", rawCount: 1, elapsedSeconds: 0.1, error: "", fatal: false, disabled: false } satisfies ScraperRunStats],
        }),
        telegramSender: async () => {
          calledOnZero = true;
          return true;
        },
      });
      assert.equal(zeroSummary.totals.matched, 0);
      assert.equal(calledOnZero, false);
      assert.equal(zeroSummary.telegram.sent, false);

      // dryRun must not mark seen or append all_tenders.csv
      const drySummary = await executeRun(
        { ...settings, dryRun: true, telegramEnabled: false },
        { scraperRunner: fakeRunner },
      );
      assert.equal(drySummary.totals.dedup_marked, 0);
      assert.equal(new DedupStore(dbPath).isSeen("Etimad", tender.title, tender.refNumber), false);
      assert.equal(fs.existsSync(path.join(tmpDir, "all_tenders.csv")), false);

      // Telegram failure defers markSeen so next run retries delivery
      const failSummary = await executeRun(settings, {
        scraperRunner: fakeRunner,
        telegramSender: async () => false,
      });
      assert.equal(failSummary.totals.dedup_marked, 0);
      assert.equal(new DedupStore(dbPath).isSeen("Etimad", tender.title, tender.refNumber), false);

      // Telegram success marks raw title as seen
      const okSummary = await executeRun(settings, {
        scraperRunner: fakeRunner,
        telegramSender: async () => true,
      });
      assert.equal(okSummary.totals.dedup_marked, 1);
      assert.equal(new DedupStore(dbPath).isSeen("Etimad", "=EV charging station rollout", "RAW-1"), true);

      const testSummary = await executeTelegramTest(settings, { testSender: async () => true });
      assert.equal(testSummary.mode, "telegram_test");
      assert.equal(testSummary.status, "ok");
      assert.equal(testSummary.telegram.sent, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("deduplicates intra-run duplicates, handles out-of-range HTML entities, computes daysLeft against effectiveClose, and keeps feed untouched on dry-run", async () => {
    const now = new Date("2026-12-19T09:00:00Z"); // 2026-12-19 12:00 KSA
    const dup = evTender("DUP-1", {
      title: "EV charger &#99999999; installation",
      closeDate: new Date("2026-12-19T21:00:00Z"), // 2026-12-20 00:00 KSA -> effectiveClose 23:59:59 KSA (36h away)
    });
    const fourDay = evTender("DAYS-4", {
      title: "EV charging station rollout",
      closeDate: new Date("2026-12-22T21:00:00Z"), // 2026-12-23 00:00 KSA -> effectiveClose 4.5d away
    });

    const { matched, diagnostics } = partitionTenders([dup, { ...dup }, fourDay], { useDedup: true, now });
    assert.equal(matched.length, 2, "Intra-run duplicate should be deduplicated");
    assert.equal(diagnostics.rejectCounts.get("Etimad")?.get("dedup"), 1);
    assert.equal(matched[0]!.daysLeft, 1, "Date-only close tomorrow must have daysLeft === 1");
    assert.equal(matched[1]!.daysLeft, 4, "Date-only close in 4.5d must have daysLeft === 4");

    // --dry-run must NOT overwrite an existing feed/tenders.json
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dry-feed-"));
    try {
      const feedPath = path.join(tmpDir, "feed", "tenders.json");
      fs.mkdirSync(path.dirname(feedPath), { recursive: true });
      const sentinel = '{"version":1,"sentinel":true}\n';
      fs.writeFileSync(feedPath, sentinel, "utf8");

      const summary = await executeRun(
        {
          outputDir: tmpDir,
          seenDbPath: path.join(tmpDir, "seen.db"),
          logLevel: "ERROR",
          runWindowHours: 720,
          closeWindowDays: 365,
          disabledScrapers: new Set(),
          telegramEnabled: false,
          dryRun: true,
          feedPath,
        },
        {
          now,
          scraperRunner: async () => ({
            tenders: [fourDay],
            stats: [{ site: "Etimad", rawCount: 1, elapsedSeconds: 0.1, error: "", fatal: false, disabled: false }],
          }),
        },
      );
      assert.equal(fs.readFileSync(feedPath, "utf8"), sentinel, "dry-run must not overwrite feed/tenders.json");
      assert.equal(summary.feed?.written, false);
      assert.equal(summary.errors.length, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("allows --telegram-test with TENDER_DRY_RUN=true, guards daily-monitor.yml feed/token hygiene, and handles logger stream errors", async () => {
    const settings = settingsFromArgs(parseCliArgs(["--telegram-test"]), { TENDER_DRY_RUN: "true" });
    assert.equal(settings.telegramEnabled, true);

    const workflow = fs.readFileSync(path.join(PROJECT_ROOT, ".github", "workflows", "daily-monitor.yml"), "utf8");
    assert.ok(workflow.includes("git ls-remote --heads"), "Restore step must check git ls-remote --heads");
    assert.ok(!workflow.includes("if git -c"), "Restore step must not swallow git fetch errors");
    assert.ok(!workflow.includes("extraheader=${auth_header}"), "GH_TOKEN must not be passed in git -c CLI argv");
    assert.ok(workflow.includes("GIT_CONFIG_KEY_0"), "Must pass git auth header via GIT_CONFIG_* env vars");
    assert.ok(workflow.includes("success()"), "Publish step must require success()");
    assert.ok(workflow.includes("--purge"), "Workflow must purge old dedup records");
    assert.ok(workflow.includes("output/all_tenders.csv"), "Workflow must cache/preserve all_tenders.csv");

    const { closeLogging, configureLogging } = await import("../src/logger.js");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "log-err-"));
    try {
      const sink = configureLogging(tmpDir, "ERROR");
      sink.silent = true;
      assert.ok(sink.fileStream);
      assert.ok(sink.fileStream.listenerCount("error") > 0, "WriteStream must have an error listener");
      sink.fileStream.emit("error", new Error("ENOSPC simulated"));
      assert.equal(sink.fileStream, undefined);
    } finally {
      closeLogging();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("aborts timed-out scrapers via AbortSignal while preserving partial Etimad pages, marks partially delivered Telegram chunks, and returns non-zero exit codes on total failure", async () => {
    // 1) Cooperative scraper (real EtimadScraper) stops cleanly on AbortSignal and keeps page 1 results.
    const { EtimadScraper } = await import("../src/scrapers/etimad.js");
    const etimad = new EtimadScraper();
    etimad.normalBreatherMs = 5000;
    const now = new Date("2026-12-19T12:00:00Z");
    const stamp = new Date(now.getTime() - 3600_000 + 3 * 3600_000).toISOString().slice(0, 19);
    let abortedSeen = false;

    const { tenders: partialTenders, stats: partialStats } = await runScrapers([etimad], {
      timeoutMs: 80,
      ctx: {
        now: () => now,
        fetchImpl: async (input, init) => {
          init?.signal?.addEventListener("abort", () => {
            abortedSeen = true;
          });
          const page = Number(new URL(String(input)).searchParams.get("PageNumber"));
          if (page === 1) {
            return new Response(
              JSON.stringify({
                data: [
                  {
                    tenderId: 1,
                    tenderIdString: "id1==",
                    referenceNumber: "ETM-PARTIAL-1",
                    tenderName: "EV charging stations page 1",
                    submitionDate: stamp,
                    lastOfferPresentationDate: "0001-01-01T00:00:00",
                  },
                ],
              }),
              { status: 200 },
            );
          }
          // Page 2 hangs until aborted
          return await new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("Aborted")), {
              once: true,
            });
          });
        },
      },
    });
    assert.equal(partialTenders.length, 1, "Should preserve page-1 tenders on timeout");
    assert.equal(partialTenders[0]!.refNumber, "ETM-PARTIAL-1");
    assert.equal(partialStats[0]!.fatal, false);
    assert.ok(partialStats[0]!.error.includes("timed out"));
    assert.equal(abortedSeen, false); // aborted during breather sleep before page 2 even starts

    // 2) Partial Telegram delivery marks delivered tenders as seen while deferring failed chunk tenders.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "partial-tg-"));
    try {
      const dbPath = path.join(tmpDir, "seen.db");
      const t1 = evTender("TG-1", { title: "EV charger station Alpha" });
      const t2 = evTender("TG-2", { title: "EV charger station Beta" });
      const settings: RuntimeSettings = {
        outputDir: tmpDir,
        seenDbPath: dbPath,
        logLevel: "ERROR",
        runWindowHours: 720,
        closeWindowDays: 365,
        disabledScrapers: new Set(),
        telegramEnabled: true,
        dryRun: false,
        feedPath: null,
      };
      const summary = await executeRun(settings, {
        now,
        scraperRunner: async () => ({
          tenders: [t1, t2],
          stats: [{ site: "Etimad", rawCount: 2, elapsedSeconds: 0.1, error: "", fatal: false, disabled: false }],
        }),
        telegramSender: async (rows) => ({
          allSent: false,
          sentCount: 1,
          totalChunks: 2,
          deliveredTenders: [rows[0]!],
        }),
      });
      assert.equal(summary.totals.dedup_marked, 1);
      assert.equal(summary.telegram.sent, false);
      assert.ok(summary.errors.some((e) => e.includes("Telegram")));
      const store = new DedupStore(dbPath);
      assert.equal(store.isSeen("Etimad", t1.title, t1.refNumber), true);
      assert.equal(store.isSeen("Etimad", t2.title, t2.refNumber), false);

      // 3) determineExitCode returns 1 on Telegram failure, feed failure, or total scraper failure, and 0 on healthy/partial runs.
      const { determineExitCode } = await import("../src/cli.js");
      assert.equal(determineExitCode(summary, settings), 1);

      const okSummary = {
        ...summary,
        telegram: { ...summary.telegram, sent: true },
      };
      assert.equal(determineExitCode(okSummary, settings), 0);

      const feedFailSettings = { ...settings, telegramEnabled: false, feedPath: path.join(tmpDir, "feed.json") };
      assert.equal(determineExitCode({ ...okSummary, feed: { path: feedFailSettings.feedPath, written: false } }, feedFailSettings), 1);

      const allFailSummary = {
        ...okSummary,
        scrapers: [
          {
            site: "Etimad",
            status: "failed" as const,
            disabled: false,
            raw_count: 0,
            matched_count: 0,
            rejected_count: 0,
            elapsed_seconds: 0.1,
            error: "boom",
            fatal: true,
          },
          {
            site: "TenderSA",
            status: "disabled" as const,
            disabled: true,
            raw_count: 0,
            matched_count: 0,
            rejected_count: 0,
            elapsed_seconds: 0,
            error: "",
            fatal: false,
          },
        ],
      };
      assert.equal(determineExitCode(allFailSummary, { ...settings, telegramEnabled: false }), 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("strips HTML tags before decoding entities in cleanTitle so escaped angle brackets and literal comparisons are preserved", () => {
    assert.equal(cleanTitle("EV &lt;Repair&gt; station"), "EV <Repair> station");
    assert.equal(
      cleanTitle("<b>EV</b> &lt;Repair&gt; <span>station</span> &amp; ##qty 10## , , parts"),
      "EV <Repair> station &, parts",
    );
    assert.equal(cleanTitle("EV <5 &gt; 2 charging <b>station</b>"), "EV <5 > 2 charging station");
    assert.equal(
      cleanTitle("EV < 50kW &lt;Repair&gt; <!-- note --> <br/> <span>station</span>"),
      "EV < 50kW <Repair> station",
    );
    assert.equal(cleanTitle("EV &#60;Fast&#62; &#99999999; charger"), "EV <Fast> &#99999999; charger");
    assert.equal(cleanTitle("<div>  EV charging station  </div>", 15), "EV charging...");

    const { matched } = partitionTenders(
      [evTender("ENT-1", { title: "<b>EV</b> &lt;Repair&gt; charger" })],
      { useDedup: false },
    );
    assert.equal(matched.length, 1);
    assert.equal(matched[0]!.title, "EV <Repair> charger");
  });
});
