const STANDARD_DRINK_MG = 14000;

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

  for (const ev of events) {
    const mg = Number(ev.quantity_mg || 0);
    const compound = (ev.compound_name || "Unknown").trim();
    const day = String(ev.consumption_time || "").slice(0, 10) || "unknown-date";

    totalMg += mg;
    byCompound[compound] = (byCompound[compound] || 0) + mg;
    byDay[day] = (byDay[day] || 0) + mg;

    if (compound.toLowerCase() === "ethanol" || compound.toLowerCase() === "alcohol") {
      ethanolMg += mg;
    }
  }

  const activeDays = Object.keys(byDay).filter((d) => d !== "unknown-date").length;
  const avgDailyMg = activeDays > 0 ? Number((totalMg / activeDays).toFixed(2)) : 0;

  return {
    eventCount: events.length,
    totalMg: Number(totalMg.toFixed(2)),
    ethanolMg: Number(ethanolMg.toFixed(2)),
    estimatedEthanolStandardDrinks: Number((ethanolMg / STANDARD_DRINK_MG).toFixed(2)),
    activeDays,
    avgDailyMg,
    byCompound,
    byDay,
  };
}

async function generateGeminiReport(apiKey, username, timelineWindow, preStats, events) {
  const prompt = `
You are the AI Analytical Report Engine for BioTrace X, a pharmacokinetic and compound-exposure tracking platform.
Analyze the user's consumption event history below and produce a clear, accurate, well-organized analytical report.
Note: Caffeine and similar compounds follow first-order half-life decay, whereas Ethanol/Alcohol is stored in mg of pure ethanol (14,000 mg ≈ 14g standard drink) and clears at an approximately linear zero-order rate (~8,500 mg/hr in typical adults). Never confuse raw mg scale across compounds.

User: ${username}
Timeline Window: ${timelineWindow.startTime || "Beginning of History"} to ${timelineWindow.endTime}
Pre-computed Summary Metrics: ${JSON.stringify(preStats)}
Consumption Events History (chronological):
${JSON.stringify(events, null, 2)}

Return ONLY valid JSON matching this exact schema (no markdown code fences around the outer JSON):
{
  "reportTitle": "BioTrace X Pharmacokinetic & Consumption Report",
  "executiveSummary": "2-4 sentence overview of overall intake, cadence, and exposure profile across compounds (including caffeine and ethanol if present).",
  "keyMetrics": [
    { "label": "Total Logged Intake", "value": "e.g., 450 mg" },
    { "label": "Avg Daily Intake", "value": "e.g., 150 mg/day" },
    { "label": "Logged Events", "value": "e.g., 4 events" }
  ],
  "exposureAndPatternFindings": [
    "Concise bullet finding referencing specific timestamps, compounds, or doses from the history."
  ],
  "chronologicalHighlights": [
    "Short chronological summary of intake timing and cumulative stacking."
  ],
  "actionableRecommendations": [
    "Practical, evidence-informed timing or dosage adjustment based on the observed history."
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
  const lines = [
    `# ${aiReport.reportTitle || "BioTrace X Analytical Report"}`,
    `**User:** @${username}  `,
    `**Generated At:** ${new Date().toISOString()}  `,
    `**Window:** ${timelineWindow.startTime || "All History"} -> ${timelineWindow.endTime}`,
    "",
    "## 1. Executive Summary",
    aiReport.executiveSummary || "",
    "",
    "## 2. Key Metrics",
    ...(aiReport.keyMetrics || []).map((m) => `- **${m.label}:** ${m.value}`),
    `- **Computed Total Intake:** ${preStats.totalMg} mg across ${preStats.activeDays} active day(s)`,
    ...(preStats.ethanolMg > 0
      ? [`- **Ethanol Logged:** ${preStats.ethanolMg} mg (~${preStats.estimatedEthanolStandardDrinks} standard drinks)`]
      : []),
    "",
    "## 3. Exposure & Pattern Findings",
    ...(aiReport.exposureAndPatternFindings || []).map((item) => `- ${item}`),
    "",
    "## 4. Chronological Highlights",
    ...(aiReport.chronologicalHighlights || []).map((item) => `- ${item}`),
    "",
    "## 5. Actionable Recommendations",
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