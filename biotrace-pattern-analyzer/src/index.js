const STANDARD_DRINK_MG = 14000;
const ETHANOL_CLEARANCE_MG_PER_HR = 8500;

const INDUSTRY_BENCHMARKS = {
  caffeine: {
    compound: "Caffeine",
    optimalDailyTargetMg: 200,
    safeDailyCeilingMg: 400,
    halfLifeHours: 5.0,
    source: "FDA & EFSA Scientific Opinion on Caffeine Safety (400 mg/day adult ceiling)",
  },
  ethanol: {
    compound: "Ethanol",
    lowRiskDailyTargetMg: 14000,
    highIntakeCeilingMg: 28000,
    clearanceRateMgPerHour: ETHANOL_CLEARANCE_MG_PER_HR,
    source: "Standardized Pure Ethanol Reference (14,000 mg ≈ 14g standard drink; linear clearance)",
  },
  acetaminophen: {
    compound: "Acetaminophen",
    typicalSingleDoseMg: 500,
    dailyCeilingMg: 4000,
    halfLifeHours: 2.5,
    source: "Standard OTC Adult Reference (up to 500–650 mg per dose; 4,000 mg/day max label ceiling)",
  },
  ibuprofen: {
    compound: "Ibuprofen",
    typicalSingleDoseMg: 400,
    dailyCeilingMg: 1200,
    halfLifeHours: 2.0,
    source: "Standard OTC Adult Reference (200–400 mg per dose; 1,200 mg/day OTC ceiling)",
  },
};

function groupDailyAndActiveLoad(matchingEvents, startTimeIso, endTimeIso, timezoneOffsetMinutes, decayFn) {
  const dailyTotals = {};
  let totalIntakeMg = 0;

  for (const ev of matchingEvents) {
    const dose = Number(ev.quantity_mg || 0);
    totalIntakeMg += dose;

    const localMs = new Date(ev.consumption_time).getTime() - timezoneOffsetMinutes * 60000;
    const dayKey = new Date(localMs).toISOString().slice(0, 10);
    dailyTotals[dayKey] = (dailyTotals[dayKey] || 0) + dose;
  }

  const activeDaysCount = Object.keys(dailyTotals).length;

  let spanDays = activeDaysCount;
  if (startTimeIso && endTimeIso) {
    const diffDays =
      (new Date(endTimeIso).getTime() - new Date(startTimeIso).getTime()) / (1000 * 3600 * 24);
    spanDays = Math.max(1, Number(diffDays.toFixed(2)));
  }

  const avgDailyIntakeMg = Number((totalIntakeMg / activeDaysCount).toFixed(2));
  const avgOverFullSpanMg = Number((totalIntakeMg / spanDays).toFixed(2));

  const sorted = [...matchingEvents].sort(
    (a, b) => new Date(a.consumption_time) - new Date(b.consumption_time)
  );
  const simStartMs = startTimeIso
    ? new Date(startTimeIso).getTime()
    : new Date(sorted[0].consumption_time).getTime();
  const simEndMs = endTimeIso ? new Date(endTimeIso).getTime() : Date.now();

  let sumActiveSamples = 0;
  let sampleCount = 0;
  const stepMs = 30 * 60 * 1000;

  for (let t = simStartMs; t <= simEndMs; t += stepMs) {
    let activeAtT = 0;
    for (const ev of sorted) {
      const elapsedHrs = (t - new Date(ev.consumption_time).getTime()) / 3600000;
      if (elapsedHrs >= 0) {
        activeAtT += decayFn(Number(ev.quantity_mg), elapsedHrs);
      }
    }
    sumActiveSamples += activeAtT;
    sampleCount++;
  }

  const avgActiveBodyLoadMg =
    sampleCount > 0 ? Number((sumActiveSamples / sampleCount).toFixed(2)) : 0;

  return {
    totalIntakeMg: Number(totalIntakeMg.toFixed(2)),
    activeDaysCount,
    avgDailyIntakeMg,
    avgOverFullSpanMg,
    avgActiveBodyLoadMg,
    dailyBreakdown: dailyTotals,
  };
}

function analyzeCaffeineBenchmark(events, startTimeIso, endTimeIso, timezoneOffsetMinutes = 0) {
  const cafEvents = events.filter(
    (ev) => (ev.compound_name || "").trim().toLowerCase() === "caffeine"
  );

  if (cafEvents.length === 0) {
    return {
      hasData: false,
      message: "No caffeine consumption events found in the selected timeframe.",
    };
  }

  const metrics = groupDailyAndActiveLoad(
    cafEvents,
    startTimeIso,
    endTimeIso,
    timezoneOffsetMinutes,
    (dose, elapsedHrs) => dose * Math.pow(0.5, elapsedHrs / 5.0)
  );

  const { optimalDailyTargetMg, safeDailyCeilingMg, source } = INDUSTRY_BENCHMARKS.caffeine;
  const diffFromCeilingMg = Number((metrics.avgDailyIntakeMg - safeDailyCeilingMg).toFixed(2));
  const diffFromOptimalMg = Number((metrics.avgDailyIntakeMg - optimalDailyTargetMg).toFixed(2));
  const ceilingRatioPercent = Number(((metrics.avgDailyIntakeMg / safeDailyCeilingMg) * 100).toFixed(1));

  let status = "";
  let severity = "";
  let documentedEffect = "";
  let actionableSuggestion = "";

  if (metrics.avgDailyIntakeMg > safeDailyCeilingMg) {
    status = "Above Industry Safe Ceiling";
    severity = "high";
    documentedEffect =
      "Chronic A1/A2A adenosine receptor upregulation (tolerance), elevated baseline cortisol, sympathomimetic jitteriness, and reduced slow-wave deep sleep.";
    actionableSuggestion = `Reduce daily intake by ${Math.abs(diffFromCeilingMg)} mg/day (taper in 50 mg steps every 2–3 days to prevent adenosine-rebound withdrawal headaches) to get back under the 400 mg/day ceiling.`;
  } else if (metrics.avgDailyIntakeMg > optimalDailyTargetMg) {
    status = "Moderate Load (Above Optimal Focus Band)";
    severity = "warn";
    documentedEffect =
      "Within the 400 mg FDA safe limit, but exceeds the 100–200 mg optimal focus band—causing partial receptor desensitization and higher evening residual levels.";
    actionableSuggestion = `Trim ${Math.abs(diffFromOptimalMg)} mg/day (roughly 1 espresso shot or half an energy drink) and stop intake at least 8 hours before sleep so active body load falls below 50 mg.`;
  } else if (metrics.avgDailyIntakeMg >= 50) {
    status = "Optimal Ergogenic Zone";
    severity = "optimal";
    documentedEffect =
      "Sustains competitive A1/A2A adenosine blockade for alertness and reaction speed with minimal tolerance buildup or sleep-architecture disruption.";
    actionableSuggestion = `Maintain your current ${metrics.avgDailyIntakeMg} mg/day average (${Math.abs(diffFromCeilingMg)} mg below the 400 mg safety ceiling). Space doses 3–4 hours apart for steady focus.`;
  } else {
    status = "Sub-Threshold / Baseline Sensitivity";
    severity = "info";
    documentedEffect =
      "Minimal systemic CNS stimulation; endogenous adenosine receptor sensitivity remains completely unadapted.";
    actionableSuggestion = `No reduction needed (${Math.abs(diffFromCeilingMg)} mg below ceiling). Because tolerance is near zero, a single 50–100 mg dose will deliver strong acute focus when needed.`;
  }

  return {
    hasData: true,
    userMetrics: metrics,
    industryComparison: {
      benchmarkSource: source,
      recommendedOptimalMg: optimalDailyTargetMg,
      recommendedCeilingMg: safeDailyCeilingMg,
      differenceFromCeilingMg: diffFromCeilingMg,
      differenceFromOptimalMg: diffFromOptimalMg,
      ceilingUtilizationPercent: ceilingRatioPercent,
    },
    assessment: { status, severity, documentedEffect, actionableSuggestion },
  };
}

function analyzeEthanolBenchmark(events, startTimeIso, endTimeIso, timezoneOffsetMinutes = 0) {
  const ethEvents = events.filter((ev) => {
    const name = (ev.compound_name || "").trim().toLowerCase();
    return name === "ethanol" || name === "alcohol";
  });

  if (ethEvents.length === 0) {
    return {
      hasData: false,
      message: "No ethanol/alcohol consumption events found in the selected timeframe.",
    };
  }

  const base = groupDailyAndActiveLoad(
    ethEvents,
    startTimeIso,
    endTimeIso,
    timezoneOffsetMinutes,
    (dose, elapsedHrs) => Math.max(0, dose - ETHANOL_CLEARANCE_MG_PER_HR * elapsedHrs)
  );

  const avgDailyStandardDrinks = Number((base.avgDailyIntakeMg / STANDARD_DRINK_MG).toFixed(2));
  const totalStandardDrinks = Number((base.totalIntakeMg / STANDARD_DRINK_MG).toFixed(2));
  const { lowRiskDailyTargetMg, highIntakeCeilingMg, source } = INDUSTRY_BENCHMARKS.ethanol;
  const diffFromCeilingMg = Number((base.avgDailyIntakeMg - highIntakeCeilingMg).toFixed(2));
  const ceilingRatioPercent = Number(((base.avgDailyIntakeMg / highIntakeCeilingMg) * 100).toFixed(1));

  let status = "";
  let severity = "";
  let documentedEffect = "";
  let actionableSuggestion = "";

  if (base.avgDailyIntakeMg > highIntakeCeilingMg) {
    status = "Elevated Daily Alcohol Load";
    severity = "high";
    documentedEffect =
      "Sustained hepatic ADH workload, disrupted REM/deep sleep architecture, dehydration, and prolonged residual clearance times.";
    actionableSuggestion = `Average daily intake is ${avgDailyStandardDrinks} standard-drink equivalents (${base.avgDailyIntakeMg} mg/day). Space drinks out, hydrate, allow full clearance before sleep/driving, and include alcohol-free days.`;
  } else if (base.avgDailyIntakeMg > lowRiskDailyTargetMg) {
    status = "Moderate Alcohol Exposure";
    severity = "warn";
    documentedEffect =
      "Above a single standard-drink equivalent per active day; can still fragment late-cycle sleep and slow next-day recovery.";
    actionableSuggestion = `At ${avgDailyStandardDrinks} standard-drink equivalents per active day, finishing earlier in the evening gives your body time to clear ethanol before bedtime.`;
  } else {
    status = "Low / Occasional Alcohol Load";
    severity = "optimal";
    documentedEffect =
      "Relatively modest daily ethanol load on active days, clearing steadily at ~8,500 mg/hr.";
    actionableSuggestion = `Keep spacing drinks with water and avoid stacking multiple drinks close together or right before sleep.`;
  }

  return {
    hasData: true,
    userMetrics: {
      ...base,
      totalStandardDrinks,
      avgDailyStandardDrinks,
    },
    industryComparison: {
      benchmarkSource: source,
      lowRiskDailyTargetMg,
      highIntakeCeilingMg,
      differenceFromCeilingMg: diffFromCeilingMg,
      ceilingUtilizationPercent: ceilingRatioPercent,
    },
    assessment: { status, severity, documentedEffect, actionableSuggestion },
  };
}

function analyzeOtcAnalgesicBenchmark(events, key, startTimeIso, endTimeIso, timezoneOffsetMinutes = 0) {
  const cfg = INDUSTRY_BENCHMARKS[key];
  const matched = events.filter((ev) => {
    const name = (ev.compound_name || "").trim().toLowerCase();
    if (key === "acetaminophen") return name === "acetaminophen" || name === "paracetamol";
    return name === key;
  });

  if (matched.length === 0) {
    return {
      hasData: false,
      message: `No ${cfg.compound} events found in the selected timeframe.`,
    };
  }

  const metrics = groupDailyAndActiveLoad(
    matched,
    startTimeIso,
    endTimeIso,
    timezoneOffsetMinutes,
    (dose, elapsedHrs) => dose * Math.pow(0.5, elapsedHrs / cfg.halfLifeHours)
  );

  const diffFromCeilingMg = Number((metrics.avgDailyIntakeMg - cfg.dailyCeilingMg).toFixed(2));
  const ceilingRatioPercent = Number(((metrics.avgDailyIntakeMg / cfg.dailyCeilingMg) * 100).toFixed(1));

  let status = "";
  let severity = "";
  let documentedEffect = "";
  let actionableSuggestion = "";

  if (metrics.avgDailyIntakeMg > cfg.dailyCeilingMg) {
    status = `Above ${cfg.compound} Daily Reference Ceiling`;
    severity = "high";
    documentedEffect =
      key === "acetaminophen"
        ? "Daily average exceeds the 4,000 mg/day adult reference ceiling, increasing hepatic metabolic strain and risk of hepatotoxicity—especially if combined with alcohol."
        : "Daily average exceeds the 1,200 mg/day OTC reference ceiling, increasing gastrointestinal irritation, renal stress, and blood pressure effects.";
    actionableSuggestion = `Average daily intake is ${metrics.avgDailyIntakeMg} mg/day (${Math.abs(diffFromCeilingMg)} mg above the ${cfg.dailyCeilingMg} mg/day reference ceiling). Avoid exceeding label limits or combining with alcohol/other NSAIDs without medical guidance.`;
  } else if (ceilingRatioPercent >= 65) {
    status = `High-Moderate ${cfg.compound} Daily Pace`;
    severity = "warn";
    documentedEffect = `Using ${ceilingRatioPercent}% of the ${cfg.dailyCeilingMg} mg/day reference ceiling across ${metrics.activeDaysCount} active day(s) with a ~${cfg.halfLifeHours} hr half-life.`;
    actionableSuggestion = `Check dose spacing and total daily count across all combination products so you stay within the ${cfg.dailyCeilingMg} mg/day reference ceiling.`;
  } else {
    status = `Within ${cfg.compound} Daily Reference Ceiling`;
    severity = "optimal";
    documentedEffect = `Daily average (${metrics.avgDailyIntakeMg} mg/day) is ${Math.abs(diffFromCeilingMg)} mg below the ${cfg.dailyCeilingMg} mg/day reference ceiling (~${cfg.halfLifeHours} hr half-life).`;
    actionableSuggestion = `Space doses according to product labeling and avoid taking multiple pain relievers or alcohol concurrently without checking interactions.`;
  }

  return {
    hasData: true,
    userMetrics: metrics,
    industryComparison: {
      benchmarkSource: cfg.source,
      recommendedCeilingMg: cfg.dailyCeilingMg,
      differenceFromCeilingMg: diffFromCeilingMg,
      ceilingUtilizationPercent: ceilingRatioPercent,
    },
    assessment: { status, severity, documentedEffect, actionableSuggestion },
  };
}

export default {
  async fetch(request, env) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Content-Type": "application/json",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    try {
      if (!env.DB) {
        throw new Error("D1 binding 'DB' is missing in wrangler.jsonc.");
      }

      const url = new URL(request.url);
      let params = {};

      if (request.method === "GET") {
        params = {
          username: url.searchParams.get("username"),
          startTime: url.searchParams.get("startTime"),
          endTime: url.searchParams.get("endTime"),
          timezoneOffsetMinutes: url.searchParams.get("timezoneOffsetMinutes"),
        };
      } else if (request.method === "POST") {
        params = await request.json();
      } else {
        return new Response(
          JSON.stringify({ success: false, error: "Method Not Allowed. Use GET or POST." }),
          { status: 405, headers: corsHeaders }
        );
      }

      const username = params.username?.trim();
      if (!username) {
        return new Response(
          JSON.stringify({ success: false, error: "'username' is required." }),
          { status: 400, headers: corsHeaders }
        );
      }

      const startTime = params.startTime || null;
      const endTime = params.endTime || new Date().toISOString();
      const timezoneOffsetMinutes = Number(params.timezoneOffsetMinutes ?? 0);

      let query = `
        SELECT id, username, consumption_time, compound_name, quantity_mg
        FROM consumption_events
        WHERE username = ?
      `;
      const bindings = [username];

      if (startTime) {
        query += ` AND consumption_time >= ?`;
        bindings.push(startTime);
      }
      if (params.endTime) {
        query += ` AND consumption_time <= ?`;
        bindings.push(endTime);
      }

      query += ` ORDER BY consumption_time ASC`;

      const { results: events } = await env.DB.prepare(query).bind(...bindings).all();
      const safeEvents = events || [];

      const caffeineAnalysis = analyzeCaffeineBenchmark(
        safeEvents,
        startTime,
        endTime,
        timezoneOffsetMinutes
      );
      const ethanolAnalysis = analyzeEthanolBenchmark(
        safeEvents,
        startTime,
        endTime,
        timezoneOffsetMinutes
      );
      const acetaminophenAnalysis = analyzeOtcAnalgesicBenchmark(
        safeEvents,
        "acetaminophen",
        startTime,
        endTime,
        timezoneOffsetMinutes
      );
      const ibuprofenAnalysis = analyzeOtcAnalgesicBenchmark(
        safeEvents,
        "ibuprofen",
        startTime,
        endTime,
        timezoneOffsetMinutes
      );

      return new Response(
        JSON.stringify({
          success: true,
          username,
          timelineWindow: { startTime, endTime },
          ...caffeineAnalysis,
          ethanolAnalysis,
          acetaminophenAnalysis,
          ibuprofenAnalysis,
        }),
        { status: 200, headers: corsHeaders }
      );
    } catch (err) {
      return new Response(
        JSON.stringify({ success: false, error: err.message }),
        { status: 500, headers: corsHeaders }
      );
    }
  },
};