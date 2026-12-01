const COMPOUND_PARAMS = {
  caffeine: { kinetics: "first-order", halfLifeHours: 5.0, activeThresholdMg: 1.0, varianceFactor: 0.25 },
  ibuprofen: { kinetics: "first-order", halfLifeHours: 2.0, activeThresholdMg: 5.0, varianceFactor: 0.2 },
  acetaminophen: { kinetics: "first-order", halfLifeHours: 2.5, activeThresholdMg: 5.0, varianceFactor: 0.2 },
  paracetamol: { kinetics: "first-order", halfLifeHours: 2.5, activeThresholdMg: 5.0, varianceFactor: 0.2 },
  melatonin: { kinetics: "first-order", halfLifeHours: 0.9, activeThresholdMg: 0.1, varianceFactor: 0.3 },
  ethanol: {
    kinetics: "zero-order",
    eliminationRateMgPerHour: 8500,
    activeThresholdMg: 100,
    varianceFactor: 0.2,
  },
  alcohol: {
    kinetics: "zero-order",
    eliminationRateMgPerHour: 8500,
    activeThresholdMg: 100,
    varianceFactor: 0.2,
  },
  default: { kinetics: "first-order", halfLifeHours: 5.0, activeThresholdMg: 1.0, varianceFactor: 0.25 },
};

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

function getCompoundConfig(name) {
  const key = (name || "").trim().toLowerCase();
  return COMPOUND_PARAMS[key] || COMPOUND_PARAMS.default;
}

function simulateSingleEventRemaining(doseMg, elapsedHours, cfg, durationScaleMultiplier) {
  if (elapsedHours < 0 || doseMg <= 0) return 0;

  if (cfg.kinetics === "zero-order") {
    const effectiveRate = cfg.eliminationRateMgPerHour / durationScaleMultiplier;
    return Math.max(0, doseMg - effectiveRate * elapsedHours);
  }

  const effectiveHalfLife = cfg.halfLifeHours * durationScaleMultiplier;
  if (effectiveHalfLife <= 0) return 0;
  return doseMg * Math.pow(0.5, elapsedHours / effectiveHalfLife);
}

function applyScenarioToEvents(events, scenario = {}) {
  const doseMultiplier = Number(scenario.doseMultiplier ?? 1.0);
  const safeDoseMult = Number.isFinite(doseMultiplier) ? doseMultiplier : 1.0;
  const shiftHours = Number(scenario.shiftHours ?? 0);
  const safeShiftHrs = Number.isFinite(shiftHours) ? shiftHours : 0;
  const targetCompound = (scenario.targetCompound || "all").trim().toLowerCase();

  const overrides = Array.isArray(scenario.eventOverrides) ? scenario.eventOverrides : [];
  const byId = new Map();
  const byIndex = new Map();

  for (const ov of overrides) {
    if (ov.id !== undefined && ov.id !== null) byId.set(String(ov.id), ov);
    if (typeof ov.index === "number") byIndex.set(ov.index, ov);
  }

  const modified = [];
  events.forEach((ev, idx) => {
    const ov = byId.get(String(ev.id)) ?? byIndex.get(idx) ?? null;
    if (ov && ov.excluded === true) return;

    const evCompound = (ev.compound_name || "Unknown").trim().toLowerCase();
    const matchesTarget = targetCompound === "all" || evCompound === targetCompound;

    const evDoseMult =
      ov && ov.doseMultiplier !== undefined && ov.doseMultiplier !== null
        ? Number(ov.doseMultiplier)
        : matchesTarget
          ? safeDoseMult
          : 1.0;

    const baseDose =
      ov && ov.quantity_mg !== undefined && ov.quantity_mg !== null
        ? Number(ov.quantity_mg)
        : Number(ev.quantity_mg || 0) * evDoseMult;

    const evShiftHrs =
      ov && ov.shiftHours !== undefined && ov.shiftHours !== null
        ? Number(ov.shiftHours)
        : matchesTarget
          ? safeShiftHrs
          : 0;

    const baseTimeMs =
      ov && ov.consumption_time
        ? new Date(ov.consumption_time).getTime()
        : new Date(ev.consumption_time).getTime();

    modified.push({
      ...ev,
      quantity_mg: Math.max(0, baseDose),
      consumption_time: new Date(baseTimeMs + evShiftHrs * 3600000).toISOString(),
    });
  });

  return modified;
}

function simulateCurveGrid(
  events,
  compoundNames,
  startMs,
  endMs,
  stepMs,
  durationScaleMultiplier = 1.0,
  targetCompound = "all"
) {
  const safeDurMult = Number(durationScaleMultiplier) > 0 ? Number(durationScaleMultiplier) : 1.0;
  const cleanTarget = (targetCompound || "all").trim().toLowerCase();
  const stepHours = stepMs / 3600000;

  const timestamps = [];
  const seriesByCompound = {};
  const boundsByCompound = {};
  const metricsByCompound = {};

  for (const name of compoundNames) {
    const cfg = getCompoundConfig(name);
    seriesByCompound[name] = [];
    boundsByCompound[name] = { lowerBoundMg: [], upperBoundMg: [] };
    metricsByCompound[name] = {
      compound: name,
      kinetics: cfg.kinetics,
      peakMg: 0,
      peakTime: new Date(startMs).toISOString(),
      aucMgHours: 0,
      residualMgAtEnd: 0,
      activeMinutes: 0,
    };
  }

  const combined = [];
  const lowerBound = [];
  const upperBound = [];
  const overlapFlags = [];

  let peakMg = 0;
  let peakTime = new Date(startMs).toISOString();
  let aucMgHours = 0;

  for (let t = startMs, stepIdx = 0; t <= endMs; t += stepMs, stepIdx++) {
    const iso = new Date(t).toISOString();
    timestamps.push(iso);

    let totalBase = 0;
    let totalFast = 0;
    let totalSlow = 0;
    let activeCompounds = 0;

    for (const name of compoundNames) {
      const cfg = getCompoundConfig(name);
      const appliesToThis = cleanTarget === "all" || name.toLowerCase() === cleanTarget;
      const compDurMult = appliesToThis ? safeDurMult : 1.0;

      const fastScale = compDurMult * (1 - cfg.varianceFactor);
      const slowScale = compDurMult * (1 + cfg.varianceFactor);

      let compBase = 0;
      let compFast = 0;
      let compSlow = 0;

      for (const ev of events) {
        if ((ev.compound_name || "Unknown").trim() !== name) continue;
        const dose = Number(ev.quantity_mg || 0);
        const eventMs = new Date(ev.consumption_time).getTime();
        const elapsedHrs = (t - eventMs) / 3600000;

        compBase += simulateSingleEventRemaining(dose, elapsedHrs, cfg, compDurMult);
        compFast += simulateSingleEventRemaining(dose, elapsedHrs, cfg, fastScale);
        compSlow += simulateSingleEventRemaining(dose, elapsedHrs, cfg, slowScale);
      }

      const roundedComp = Number(compBase.toFixed(2));
      seriesByCompound[name].push(roundedComp);
      boundsByCompound[name].lowerBoundMg.push(Number(Math.min(compFast, compSlow).toFixed(2)));
      boundsByCompound[name].upperBoundMg.push(Number(Math.max(compFast, compSlow).toFixed(2)));

      const m = metricsByCompound[name];
      if (compBase > m.peakMg) {
        m.peakMg = compBase;
        m.peakTime = iso;
      }
      if (compBase >= cfg.activeThresholdMg) {
        activeCompounds++;
        if (stepIdx > 0) m.activeMinutes += Math.round(stepMs / 60000);
      }
      if (stepIdx > 0) {
        const prevComp = seriesByCompound[name][stepIdx - 1];
        m.aucMgHours += ((prevComp + compBase) / 2) * stepHours;
      }

      totalBase += compBase;
      totalFast += compFast;
      totalSlow += compSlow;
    }

    const roundedTotal = Number(totalBase.toFixed(2));
    combined.push(roundedTotal);
    lowerBound.push(Number(Math.min(totalFast, totalSlow).toFixed(2)));
    upperBound.push(Number(Math.max(totalFast, totalSlow).toFixed(2)));
    overlapFlags.push(activeCompounds >= 2);

    if (totalBase > peakMg) {
      peakMg = totalBase;
      peakTime = iso;
    }

    if (stepIdx > 0) {
      const prevTotal = combined[stepIdx - 1];
      aucMgHours += ((prevTotal + totalBase) / 2) * stepHours;
    }
  }

  for (const name of compoundNames) {
    const m = metricsByCompound[name];
    const series = seriesByCompound[name];
    m.peakMg = Number(m.peakMg.toFixed(2));
    m.aucMgHours = Number(m.aucMgHours.toFixed(2));
    m.residualMgAtEnd = series.length ? series[series.length - 1] : 0;
  }

  const windows = [];
  let currentWin = null;

  for (let i = 0; i < timestamps.length; i++) {
    if (overlapFlags[i]) {
      if (!currentWin) {
        currentWin = {
          startTime: timestamps[i],
          endTime: timestamps[i],
          peakCombinedMg: combined[i],
          durationMinutes: 0,
        };
      } else {
        currentWin.endTime = timestamps[i];
        currentWin.durationMinutes = Math.round(
          (new Date(currentWin.endTime).getTime() - new Date(currentWin.startTime).getTime()) / 60000
        );
        if (combined[i] > currentWin.peakCombinedMg) {
          currentWin.peakCombinedMg = combined[i];
        }
      }
    } else if (currentWin) {
      windows.push(currentWin);
      currentWin = null;
    }
  }
  if (currentWin) windows.push(currentWin);

  const totalOverlapMinutes = windows.reduce((acc, w) => acc + w.durationMinutes, 0);
  const residualMgAtEnd = combined.length ? combined[combined.length - 1] : 0;

  return {
    timestamps,
    seriesByCompound,
    boundsByCompound,
    metricsByCompound,
    combined,
    lowerBound,
    upperBound,
    overlapFlags,
    windows,
    totalOverlapMinutes,
    peakMg: Number(peakMg.toFixed(2)),
    peakTime,
    aucMgHours: Number(aucMgHours.toFixed(2)),
    residualMgAtEnd: Number(residualMgAtEnd.toFixed(2)),
  };
}

function buildVisualizationPayload(events, startTimeIso, endTimeIso, stepMinutes = 30, scenario = {}) {
  const sorted = [...events].sort(
    (a, b) => new Date(a.consumption_time) - new Date(b.consumption_time)
  );

  const startMs = startTimeIso
    ? new Date(startTimeIso).getTime()
    : sorted.length
      ? new Date(sorted[0].consumption_time).getTime()
      : Date.now() - 12 * 3600 * 1000;

  const endMs = endTimeIso ? new Date(endTimeIso).getTime() : Date.now();
  const safeStepMs = Math.max(5, Math.min(180, Number(stepMinutes) || 30)) * 60 * 1000;
  const targetCompound = scenario.targetCompound || "all";

  const modifiedEvents = applyScenarioToEvents(sorted, scenario);
  const compoundNames = Array.from(
    new Set([
      ...sorted.map((ev) => (ev.compound_name || "Unknown").trim()),
      ...modifiedEvents.map((ev) => (ev.compound_name || "Unknown").trim()),
    ])
  );

  const baselineSim = simulateCurveGrid(sorted, compoundNames, startMs, endMs, safeStepMs, 1.0, "all");
  const scenarioSim = simulateCurveGrid(
    modifiedEvents,
    compoundNames,
    startMs,
    endMs,
    safeStepMs,
    scenario.halfLifeMultiplier ?? 1.0,
    targetCompound
  );

  const deltaFromBaselineMg = scenarioSim.combined.map((val, idx) =>
    Number((val - baselineSim.combined[idx]).toFixed(2))
  );

  const byCompoundSummary = {};
  for (const name of compoundNames) {
    const b = baselineSim.metricsByCompound[name];
    const s = scenarioSim.metricsByCompound[name];
    const aucDelta = Number((s.aucMgHours - b.aucMgHours).toFixed(2));
    const aucPct = b.aucMgHours > 0 ? Number(((aucDelta / b.aucMgHours) * 100).toFixed(1)) : 0;

    byCompoundSummary[name] = {
      compound: name,
      kinetics: b.kinetics,
      accumulation: {
        baselineMgHours: b.aucMgHours,
        scenarioMgHours: s.aucMgHours,
        deltaMgHours: aucDelta,
        percentChange: aucPct,
      },
      peakExposure: {
        baselinePeakMg: b.peakMg,
        baselinePeakTime: b.peakTime,
        scenarioPeakMg: s.peakMg,
        scenarioPeakTime: s.peakTime,
        deltaPeakMg: Number((s.peakMg - b.peakMg).toFixed(2)),
      },
      residualExposure: {
        baselineResidualMg: b.residualMgAtEnd,
        scenarioResidualMg: s.residualMgAtEnd,
        deltaResidualMg: Number((s.residualMgAtEnd - b.residualMgAtEnd).toFixed(2)),
      },
      activeMinutes: {
        baseline: b.activeMinutes,
        scenario: s.activeMinutes,
      },
    };
  }

  const aucDelta = Number((scenarioSim.aucMgHours - baselineSim.aucMgHours).toFixed(2));
  const aucPercentChange =
    baselineSim.aucMgHours > 0
      ? Number(((aucDelta / baselineSim.aucMgHours) * 100).toFixed(1))
      : 0;

  return {
    timestamps: baselineSim.timestamps,
    compounds: compoundNames,
    seriesByCompound: baselineSim.seriesByCompound,
    scenarioSeriesByCompound: scenarioSim.seriesByCompound,
    boundsByCompound: baselineSim.boundsByCompound,
    byCompoundSummary,
    combinedExposure: {
      baselineMg: baselineSim.combined,
      uncertaintyRange: {
        lowerBoundMg: baselineSim.lowerBound,
        upperBoundMg: baselineSim.upperBound,
      },
    },
    overlapPeriods: baselineSim.windows,
    overlapFlags: baselineSim.overlapFlags,
    scenarioComparison: {
      parameters: {
        targetCompound,
        doseMultiplier: Number(scenario.doseMultiplier ?? 1.0),
        halfLifeMultiplier: Number(scenario.halfLifeMultiplier ?? 1.0),
        shiftHours: Number(scenario.shiftHours ?? 0),
        overrideCount: Array.isArray(scenario.eventOverrides) ? scenario.eventOverrides.length : 0,
      },
      scenarioMg: scenarioSim.combined,
      deltaFromBaselineMg,
    },
    scenarioSummary: {
      accumulation: {
        baselineMgHours: baselineSim.aucMgHours,
        scenarioMgHours: scenarioSim.aucMgHours,
        deltaMgHours: aucDelta,
        percentChange: aucPercentChange,
      },
      peakExposure: {
        baselinePeakMg: baselineSim.peakMg,
        baselinePeakTime: baselineSim.peakTime,
        scenarioPeakMg: scenarioSim.peakMg,
        scenarioPeakTime: scenarioSim.peakTime,
        deltaPeakMg: Number((scenarioSim.peakMg - baselineSim.peakMg).toFixed(2)),
      },
      overlapPeriods: {
        baselineWindows: baselineSim.windows,
        scenarioWindows: scenarioSim.windows,
        baselineCount: baselineSim.windows.length,
        scenarioCount: scenarioSim.windows.length,
        deltaCount: scenarioSim.windows.length - baselineSim.windows.length,
        baselineOverlapMinutes: baselineSim.totalOverlapMinutes,
        scenarioOverlapMinutes: scenarioSim.totalOverlapMinutes,
        deltaOverlapMinutes: scenarioSim.totalOverlapMinutes - baselineSim.totalOverlapMinutes,
      },
      residualExposure: {
        baselineResidualMg: baselineSim.residualMgAtEnd,
        scenarioResidualMg: scenarioSim.residualMgAtEnd,
        deltaResidualMg: Number(
          (scenarioSim.residualMgAtEnd - baselineSim.residualMgAtEnd).toFixed(2)
        ),
      },
    },
  };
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

      const body = await request.json();
      const username = body.username?.trim();
      const password = request.headers.get("X-Password") || body.password;
      const startTime = body.startTime || null;
      const endTime = body.endTime || new Date().toISOString();
      const stepMinutes = body.stepMinutes ?? 30;
      const scenario = body.scenario || {};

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
        SELECT id, username, consumption_time, compound_name, quantity_mg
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

      const vizPayload = buildVisualizationPayload(
        safeEvents,
        startTime,
        endTime,
        stepMinutes,
        scenario
      );

      return new Response(
        JSON.stringify({
          success: true,
          username,
          eventCount: safeEvents.length,
          timelineWindow: { startTime, endTime, stepMinutes },
          ...vizPayload,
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