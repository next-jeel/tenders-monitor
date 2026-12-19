import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { matchTender } from "../src/keywords.js";

describe("keywords business classification", () => {
  it("rejects generic electrical spare parts for EVS", () => {
    const result = matchTender("توريد و مواد كهربائية قطع غيار و قواطع");
    assert.equal(result.matched, false);
    assert.equal(result.company, "");
  });

  it("rejects live naval fleet electric generator false positive and generic Arabic/English electric motors & generators", () => {
    const falsePositives: [string, string][] = [
      [
        "توريد مولدات كهربائية مركز التموين البحري بالاسطول الشرقي",
        "القوات البحرية | مركز التموين البحري بالاسطول الشرقي | تجارة قطع الغيار الجديدة | منافسة عامة",
      ],
      ["إصلاح محرك كهربائي لسفن الأسطول الشرقي", "القوات البحرية | صيانة وإصلاح"],
      ["توريد قطع غيار كهربائية للسيارات", "قطع غيار دينمو وإنارة"],
      ["Preventive maintenance for naval fleet electric generators", "Marine supply center"],
      ["Supply of spare parts for naval fleet electric generator set", "Fleet maintenance division"],
      ["Electric Motor Repair", "Repair and Rehabilitation of an Electric Motor."],
      ["Website development and mobile application development for customer portal", "Backend analytics and hosting."],
      ["Battery energy storage system with substation and transformer upgrade", "Cable laying and civil works."],
    ];

    for (const [title, desc] of falsePositives) {
      const result = matchTender(title, desc);
      assert.equal(result.matched, false, `Expected reject for: ${title} (got ${JSON.stringify(result)})`);
      assert.equal(result.company, "");
    }
  });

  it("matches explicit electric vehicle spare parts and diacritic/hamza Arabic variants for EVS", () => {
    const result = matchTender("توريد قطع غيار للمركبات الكهربائية");
    assert.equal(result.matched, true);
    assert.equal(result.company, "EVS");
    assert.ok(result.matchedKeywords.includes("قطع غيار"));

    const diacritics = matchTender("صيانة السيّارات الكهربائيّة وتحديث برمجي لوحدة البطارية");
    assert.equal(diacritics.matched, true);
    assert.equal(diacritics.company, "EVS");
  });

  it("matches electric fleet maintenance for EVS", () => {
    const result = matchTender("صيانة أَسطُول كَهْرَبَائِيّ");
    assert.equal(result.matched, true);
    assert.equal(result.company, "EVS");
    assert.ok(result.matchedKeywords.includes("أسطول كهربائي"));
  });

  it("matches Climatech charging station deployment and real live EV panel / hospital charger tenders", () => {
    const result = matchTender(
      "Supply and installation of EV charging stations",
      "Includes charger installation and commissioning for public parking.",
    );
    assert.equal(result.matched, true);
    assert.equal(result.company, "Climatech");
    assert.ok(
      result.matchedKeywords.includes("charging station") || result.matchedKeywords.includes("charger installation"),
    );

    // Live Etimad tender: electrical panel specifically for EV chargers
    const panel = matchTender(
      "توريد وتركيب لوحة كهربائية (خاصة بشواحن السيارات كهربائية) بمستشفى قوى الأمن بمكة المكرمة",
    );
    assert.equal(panel.matched, true);
    assert.equal(panel.company, "Climatech");

    // Layer 3 override: genuine EV charging station with a backup electric generator stays matched
    const withGen = matchTender("توريد وتركيب محطات شحن للسيارات الكهربائية مع مولد كهربائي احتياطي");
    assert.equal(withGen.matched, true);
    assert.equal(withGen.company, "Climatech");
  });

  it("matches Climatech consultation and CPMS scope", () => {
    const result = matchTender(
      "Consultation and site assessment for EV charging network rollout",
      "Includes CPMS SaaS, regulatory approvals, and CPO operations for public charging.",
    );
    assert.equal(result.matched, true);
    assert.equal(result.company, "Climatech");
    assert.ok(result.matchedKeywords.some((kw) => ["consultation", "site assessment", "cpms"].includes(kw)));
  });

  it("matches EVS firmware and HV battery module scope", () => {
    const result = matchTender(
      "EV firmware update and HV battery module repair for electric bus fleet",
      "Includes BMS diagnostics, inverter repair, and extended service packages.",
    );
    assert.equal(result.matched, true);
    assert.equal(result.company, "EVS");
    assert.ok(result.matchedKeywords.some((kw) => ["firmware", "battery module", "bms"].includes(kw)));
  });

  it("classifies combined charging and fleet maintenance as Both", () => {
    const result = matchTender(
      "EV charging station deployment and electric bus fleet maintenance",
      "Includes OCPP chargers and EV workshop servicing.",
    );
    assert.equal(result.matched, true);
    assert.equal(result.company, "Both");
  });

  it("rejects non-EV regulatory approvals, SEC certification, and CPO tenders while keeping them with EV context", () => {
    const nonEv: [string, string][] = [
      ["Hospital construction and municipal regulatory approvals", "Civil and architectural works."],
      ["SEC certified switchgear and panel upgrade for hospital", "Medium voltage distribution."],
      ["SEC certification consulting for industrial warehouse", "Electrical compliance audit."],
      ["CPO advisory services for corporate procurement transformation", "Chief Procurement Officer training."],
      ["CPO consultation and regulatory approval for procurement department", "Enterprise sourcing."],
    ];
    for (const [title, desc] of nonEv) {
      const result = matchTender(title, desc);
      assert.equal(result.matched, false, `Expected reject for: ${title} (got ${JSON.stringify(result)})`);
    }

    const withEv = matchTender("SEC certified EV charger installation and CPO setup", "Public charging rollout.");
    assert.equal(withEv.matched, true);
    assert.equal(withEv.company, "Climatech");
  });

  it("blocks drone, forklift, and phone charging stations from self-bypassing negative rules", () => {
    const nonVehicleChargers: [string, string][] = [
      ["Supply of drone charging station for perimeter surveillance", "Autonomous UAV docking pads."],
      ["Supply of forklift charging station for logistics warehouse", "Material handling bay."],
      ["Airport phone charger and charging station kiosk", "Passenger lounge amenities."],
      ["توريد محطة شحن جوال وشاحن جوال لصالات الانتظار", "خدمات الركاب"],
    ];
    for (const [title, desc] of nonVehicleChargers) {
      const result = matchTender(title, desc);
      assert.equal(result.matched, false, `Expected reject for: ${title} (got ${JSON.stringify(result)})`);
    }
  });

  it("does not allow evsSimple cleared by evsSupplyNegative to override shared negative keywords", () => {
    // Triggers evsSimple ("ev service") + evsSupplyNegative ("electrical materials", no vehicle anchor -> evsHits cleared)
    // plus generalEv ("electric car" — wait, "electric car" has no vehicle anchor in evsVehicleAnchors!) and shared negative ("substation").
    // Since evsHits was cleared by evsSupplyNegative, evsSimple must NOT trigger hasClearMatch to override "substation".
    const result = matchTender(
      "EV service electrical materials and substation cable laying for electric car display",
      "Circuit breakers and breaker panel supply.",
    );
    assert.equal(result.matched, false, `Expected shared_negative reject, got ${JSON.stringify(result)}`);
    assert.equal(result.rejectReason, "shared_negative");
  });
});
