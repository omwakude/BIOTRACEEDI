const STANDARD_DRINK_MG = 14000;
const ETHANOL_CLEARANCE_MG_PER_HR = 8500;

function isEthanol(name) {
  const key = (name || "").trim().toLowerCase();
  return key === "ethanol" || key === "alcohol";
}

async function hashPassword(password) {
  const data = new TextEncoder().encode(password);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function verifyCredentials(db, username, password) {
  if (!password) return false;
  const incomingHash = await hashPassword(password);
  const userRow = await db
    .prepare(`SELECT password_hash FROM users WHERE username = ?`)
    .bind(username)
    .first();
  return Boolean(userRow && userRow.password_hash === incomingHash);
}

function buildPreStats(events) {
  let totalMg = 0;
  let ethanolMg = 0;
  const byCompound = {};
  const byDay = {};
  const compoundBuckets = {};

  for (const ev of events) {
    const mg = Number(ev.quantity_mg || 0);
    const compound = (ev.compound_name || "Unknown").trim() || "Unknown";
    const day = String(ev.consumption_time || "").slice(0, 10) || "unknown-date";

    totalMg += mg;
    byCompound[compound] = (byCompound[compound] || 0) + mg;
    byDay[day] = (byDay[day] || 0) + mg;

    if (isEthanol(compound)) {
      ethanolMg += mg;
    }

    if (!compoundBuckets[compound]) {
      compoundBuckets[compound] = {
        compound,
        kinetics: isEthanol(compound) ? "zero-order-linear" : "first-order-exponential",
        totalMg: 0,
        eventCount: 0,
        days: new Set(),
        events: [],
      };
    }

    compoundBuckets[compound].totalMg += mg;
    compoundBuckets[compound].eventCount += 1;
    if (day !== "unknown-date") {
      compoundBuckets[compound].days.add(day);
    }
    compoundBuckets[compound].events.push({
      consumption_time: ev.consumption_time,
      quantity_mg: mg,
    });
  }

  const activeDays = Object.keys(byDay).filter((d) => d !== "unknown-date").length;
  const avgDailyMg = activeDays > 0 ? Number((totalMg / activeDays).toFixed(2)) : 0;

  const byCompoundBreakdown = {};
  for (const [name, bucket] of Object.entries(compoundBuckets)) {
    const cDays = bucket.days.size;
    const cTotal = Number(bucket.totalMg.toFixed(2));
    const cAvgDaily = cDays > 0 ? Number((cTotal / cDays).toFixed(2)) : cTotal;
    const entry = {
      compound: name,
      kinetics: bucket.kinetics,
      totalMg: cTotal,
      eventCount: bucket.eventCount,
      activeDays: cDays,
      avgDailyMg: cAvgDaily,
      events: bucket.events,
    };
    if (isEthanol(name)) {
      entry.estimatedStandardDrinks = Number((cTotal / STANDARD_DRINK_MG).toFixed(2));
      entry.avgDailyStandardDrinks = Number((cAvgDaily / STANDARD_DRINK_MG).toFixed(2));
      entry.clearanceRateMgPerHour = ETHANOL_CLEARANCE_MG_PER_HR;
    }
    byCompoundBreakdown[name] = entry;
  }

  return {
    eventCount: events.length,
    totalMg: Number(totalMg.toFixed(2)),
    ethanolMg: Number(ethanolMg.toFixed(2)),
    estimatedEthanolStandardDrinks: Number((ethanolMg / STANDARD_DRINK_MG).toFixed(2)),
    activeDays,
    avgDailyMg,
    byCompound,
    byCompoundBreakdown,
    byDay,
  };
}

async function generateGeminiReport(apiKey, username, timelineWindow, preStats, events) {
  const prompt = `
You are the AI Analytical Report Engine for BioTrace X, a pharmacokinetic and compound-exposure tracking platform.
Analyze the user's consumption event history below and produce a report that is explicitly **compound-specific**, breaking down each compound separately before overall synthesis.

Pharmacokinetic rules:
- Caffeine & similar compounds: first-order half-life decay (e.g., ~5 hr half-life for caffeine).
- Ethanol / Alcohol: stored in mg of pure ethanol (14,000 mg ≈ 14g standard drink) and clears at a roughly linear zero-order rate (~8,500 mg/hr in typical adults).
- Never mix or sum raw mg across chemically distinct compounds as if they were the same substance.

User: ${username}
Timeline Window: ${timelineWindow.startTime || "Beginning of History"} to ${timelineWindow.endTime}
Pre-computed Summary Metrics & Per-Compound Breakdown: ${JSON.stringify(preStats)}
Consumption Events History (chronological):
${JSON.stringify(events, null, 2)}

Return ONLY valid JSON matching this exact schema (no markdown code fences around the outer JSON):
{
  "reportTitle": "BioTrace X Compound-Specific Consumption Report",
  "executiveSummary": "2-4 sentence overview noting each tracked compound separately, its cadence, and its exposure profile.",
  "keyMetrics": [
    { "label": "Caffeine Total", "value": "e.g., 190 mg (2 logs)" },
    { "label": "Ethanol Total", "value": "e.g., 14,000 mg (~1.00 std drink)" },
    { "label": "Tracked Compounds", "value": "e.g., 2 compounds" },
    { "label": "Active Days", "value": "e.g., 2 days" }
  ],
  "compoundBreakdowns": [
    {
      "compound": "Exact compound name (e.g., Caffeine or Ethanol)",
      "kineticsLabel": "e.g., First-Order Half-Life Decay or Zero-Order Linear Clearance (~8,500 mg/hr)",
      "totalSummary": "e.g., 190 mg across 2 entries (~95 mg/day)",
      "overview": "1-2 sentences specific to this compound's timing, doses, and clearance behavior.",
      "findings": [
        "Compound-specific finding referencing timestamps and mg doses for this compound only."
      ],
      "recommendations": [
        "Compound-specific timing or dose recommendation for this compound."
      ]
    }
  ],
  "exposureAndPatternFindings": [
    "Cross-compound or timing interaction findings (e.g., overlapping caffeine and ethanol windows)."
  ],
  "chronologicalHighlights": [
    "Chronological timeline highlights labeled by compound and dose."
  ],
  "actionableRecommendations": [
    "Overall routine and timing recommendations."
  ],
  "disclaimer": "Informational pharmacokinetic analysis only; not medical advice."
}
`.trim();

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(
    apiKey
  )}`;

  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.25,
        responseMimeType: "application/json",
      },
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Gemini API error (${response.status}): ${errText}`);
  }

  const geminiJson = await response.json();
  const rawText = geminiJson?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) {
    throw new Error("Gemini returned an empty report response.");
  }

  return JSON.parse(rawText);
}

function formatReportAsMarkdown(username, timelineWindow, preStats, aiReport) {
  const compoundSections = [];
  const breakdowns = Array.isArray(aiReport.compoundBreakdowns) ? aiReport.compoundBreakdowns : [];

  if (breakdowns.length > 0) {
    for (const cb of breakdowns) {
      compoundSections.push(
        `### Compound: ${cb.compound}`,
        `**Kinetics:** ${cb.kineticsLabel || "Standard"} | **Intake:** ${cb.totalSummary || ""}`,
        cb.overview || "",
        ...(cb.findings || []).map((f) => `- Finding: ${f}`),
        ...(cb.recommendations || []).map((r) => `- Recommendation: ${r}`),
        ""
      );
    }
  } else {
    for (const [name, info] of Object.entries(preStats.byCompoundBreakdown || {})) {
      compoundSections.push(
        `### Compound: ${name}`,
        `- **Total:** ${info.totalMg} mg across ${info.eventCount} event(s) (${info.avgDailyMg} mg/active day)`,
        `- **Kinetics:** ${info.kinetics}`,
        ""
      );
    }
  }

  const lines = [
    `# ${aiReport.reportTitle || "BioTrace X Compound-Specific Report"}`,
    `**User:** @${username}  `,
    `**Generated At:** ${new Date().toISOString()}  `,
    `**Window:** ${timelineWindow.startTime || "All History"} -> ${timelineWindow.endTime}`,
    "",
    "## 1. Executive Summary",
    aiReport.executiveSummary || "",
    "",
    "## 2. Key Metrics",
    ...(aiReport.keyMetrics || []).map((m) => `- **${m.label}:** ${m.value}`),
    ...Object.entries(preStats.byCompoundBreakdown || {}).map(([name, info]) => {
      const drinkNote = info.estimatedStandardDrinks !== undefined
        ? ` (~${info.estimatedStandardDrinks} standard drinks)`
        : "";
      return `- **${name}:** ${info.totalMg} mg${drinkNote} across ${info.eventCount} log(s)`;
    }),
    "",
    "## 3. Compound-Specific Breakdowns",
    ...compoundSections,
    "## 4. Exposure & Pattern Findings",
    ...(aiReport.exposureAndPatternFindings || []).map((item) => `- ${item}`),
    "",
    "## 5. Chronological Highlights",
    ...(aiReport.chronologicalHighlights || []).map((item) => `- ${item}`),
    "",
    "## 6. Actionable Recommendations",
    ...(aiReport.actionableRecommendations || []).map((item) => `- ${item}`),
    "",
    "---",
    `*${aiReport.disclaimer || "Informational pharmacokinetic analysis only; not medical advice."}*`,
  ];
  return lines.join("\n");
}

export default {
  async fetch(request, env) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Password",
      "Content-Type": "application/json",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    if (request.method !== "POST") {
      return new Response(
        JSON.stringify({ success: false, error: "Method Not Allowed. Use POST." }),
        { status: 405, headers: corsHeaders }
      );
    }

    try {
      if (!env.DB) {
        throw new Error("D1 binding 'DB' is missing in wrangler.jsonc.");
      }
      if (!env.GEMINI_API_KEY) {
        throw new Error("Secret 'GEMINI_API_KEY' is not configured.");
      }

      const body = await request.json();
      const username = body.username?.trim();
      const password = request.headers.get("X-Password") || body.password;
      const startTime = body.startTime || null;
      const endTime = body.endTime || new Date().toISOString();

      if (!username || !password) {
        return new Response(
          JSON.stringify({ success: false, error: "'username' and 'password' are required." }),
          { status: 400, headers: corsHeaders }
        );
      }

      const authed = await verifyCredentials(env.DB, username, password);
      if (!authed) {
        return new Response(
          JSON.stringify({ success: false, error: "Invalid credentials." }),
          { status: 401, headers: corsHeaders }
        );
      }

      let sql = `
        SELECT id, username, consumption_time, compound_name, quantity_mg, created_at
        FROM consumption_events
        WHERE username = ?
      `;
      const params = [username];

      if (startTime) {
        sql += ` AND consumption_time >= ?`;
        params.push(startTime);
      }
      if (body.endTime) {
        sql += ` AND consumption_time <= ?`;
        params.push(endTime);
      }
      sql += ` ORDER BY consumption_time ASC`;

      const { results: events } = await env.DB.prepare(sql).bind(...params).all();
      const safeEvents = events || [];

      if (safeEvents.length === 0) {
        return new Response(
          JSON.stringify({
            success: true,
            hasHistory: false,
            username,
            timelineWindow: { startTime, endTime },
            message: "No consumption events found in D1 for the selected scope.",
          }),
          { status: 200, headers: corsHeaders }
        );
      }

      const preStats = buildPreStats(safeEvents);
      const timelineWindow = { startTime, endTime };
      const aiReport = await generateGeminiReport(
        env.GEMINI_API_KEY,
        username,
        timelineWindow,
        preStats,
        safeEvents
      );
      const markdownReport = formatReportAsMarkdown(
        username,
        timelineWindow,
        preStats,
        aiReport
      );

      return new Response(
        JSON.stringify({
          success: true,
          hasHistory: true,
          username,
          timelineWindow,
          preStats,
          report: aiReport,
          markdown: markdownReport,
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