const INDUSTRY_BENCHMARKS = {
  caffeine: {
    compound: "Caffeine",
    optimalDailyTargetMg: 200, // Standard ergogenic/focus sweet spot
    safeDailyCeilingMg: 400,   // FDA / EFSA general adult daily limit
    halfLifeHours: 5.0,
    source: "FDA & EFSA Scientific Opinion on Caffeine Safety (400 mg/day adult ceiling)",
  },
};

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

  // 1. Group intake by local calendar day
  const dailyTotals = {};
  let totalIntakeMg = 0;

  for (const ev of cafEvents) {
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

  // 2. Model time-weighted average active caffeine in body across the timeframe (30-min steps)
  const sorted = [...cafEvents].sort(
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
        activeAtT += Number(ev.quantity_mg) * Math.pow(0.5, elapsedHrs / 5.0);
      }
    }
    sumActiveSamples += activeAtT;
    sampleCount++;
  }

  const avgActiveBodyLoadMg =
    sampleCount > 0 ? Number((sumActiveSamples / sampleCount).toFixed(2)) : 0;

  // 3. Industry-Recommended Comparison & Difference Score
  const { optimalDailyTargetMg, safeDailyCeilingMg, source } = INDUSTRY_BENCHMARKS.caffeine;

  const diffFromCeilingMg = Number((avgDailyIntakeMg - safeDailyCeilingMg).toFixed(2));
  const diffFromOptimalMg = Number((avgDailyIntakeMg - optimalDailyTargetMg).toFixed(2));
  const ceilingRatioPercent = Number(((avgDailyIntakeMg / safeDailyCeilingMg) * 100).toFixed(1));

  // 4. Science-Based Suggestion Based on Difference Score
  let status = "";
  let severity = "";
  let documentedEffect = "";
  let actionableSuggestion = "";

  if (avgDailyIntakeMg > safeDailyCeilingMg) {
    status = "Above Industry Safe Ceiling";
    severity = "high";
    documentedEffect =
      "Chronic A1/A2A adenosine receptor upregulation (tolerance), elevated baseline cortisol, sympathomimetic jitteriness, and reduced slow-wave deep sleep.";
    actionableSuggestion = `Reduce daily intake by ${Math.abs(diffFromCeilingMg)} mg/day (taper in 50 mg steps every 2–3 days to prevent adenosine-rebound withdrawal headaches) to get back under the 400 mg/day ceiling.`;
  } else if (avgDailyIntakeMg > optimalDailyTargetMg) {
    status = "Moderate Load (Above Optimal Focus Band)";
    severity = "warn";
    documentedEffect =
      "Within the 400 mg FDA safe limit, but exceeds the 100–200 mg optimal focus band—causing partial receptor desensitization and higher evening residual levels.";
    actionableSuggestion = `Trim ${Math.abs(diffFromOptimalMg)} mg/day (roughly 1 espresso shot or half an energy drink) and stop intake at least 8 hours before sleep so active body load falls below 50 mg.`;
  } else if (avgDailyIntakeMg >= 50) {
    status = "Optimal Ergogenic Zone";
    severity = "optimal";
    documentedEffect =
      "Sustains competitive A1/A2A adenosine blockade for alertness and reaction speed with minimal tolerance buildup or sleep-architecture disruption.";
    actionableSuggestion = `Maintain your current ${avgDailyIntakeMg} mg/day average (${Math.abs(diffFromCeilingMg)} mg below the 400 mg safety ceiling). Space doses 3–4 hours apart for steady focus.`;
  } else {
    status = "Sub-Threshold / Baseline Sensitivity";
    severity = "info";
    documentedEffect =
      "Minimal systemic CNS stimulation; endogenous adenosine receptor sensitivity remains completely unadapted.";
    actionableSuggestion = `No reduction needed (${Math.abs(diffFromCeilingMg)} mg below ceiling). Because tolerance is near zero, a single 50–100 mg dose will deliver strong acute focus when needed.`;
  }

  return {
    hasData: true,
    userMetrics: {
      totalIntakeMg: Number(totalIntakeMg.toFixed(2)),
      activeDaysCount,
      avgDailyIntakeMg,
      avgOverFullSpanMg,
      avgActiveBodyLoadMg,
      dailyBreakdown: dailyTotals,
    },
    industryComparison: {
      benchmarkSource: source,
      recommendedOptimalMg: optimalDailyTargetMg,
      recommendedCeilingMg: safeDailyCeilingMg,
      differenceFromCeilingMg: diffFromCeilingMg,
      differenceFromOptimalMg: diffFromOptimalMg,
      ceilingUtilizationPercent: ceilingRatioPercent,
    },
    assessment: {
      status,
      severity,
      documentedEffect,
      actionableSuggestion,
    },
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
        bindings.push(params.endTime);
      }

      query += ` ORDER BY consumption_time ASC`;

      const { results: events } = await env.DB.prepare(query).bind(...bindings).all();

      const analysis = analyzeCaffeineBenchmark(
        events || [],
        startTime,
        endTime,
        timezoneOffsetMinutes
      );

      return new Response(
        JSON.stringify({
          success: true,
          username,
          timelineWindow: { startTime, endTime },
          ...analysis,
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