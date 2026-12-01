const DEFAULT_ETHANOL_RATE_MG_PER_HR = 8500;
const STANDARD_DRINK_MG = 14000;

const DEFAULT_HALF_LIVES_HOURS = {
  caffeine: 5.0,
  ibuprofen: 2.0,
  acetaminophen: 2.5,
  paracetamol: 2.5,
  melatonin: 0.9,
  default: 5.0,
};

function normalizeCompoundKey(name) {
  return (name || "").trim().toLowerCase();
}

function isEthanolCompound(name) {
  const key = normalizeCompoundKey(name);
  return key === "ethanol" || key === "alcohol";
}

function getDefaultHalfLife(name) {
  const key = normalizeCompoundKey(name);
  return DEFAULT_HALF_LIVES_HOURS[key] ?? DEFAULT_HALF_LIVES_HOURS.default;
}

function calculateRemainingMg(doseMg, elapsedHours, compoundName, options = {}) {
  if (elapsedHours <= 0 || doseMg <= 0) return 0;

  if (isEthanolCompound(compoundName)) {
    const rateMgPerHr =
      Number(options.eliminationRateMgPerHour ?? options.rateMgPerHour) > 0
        ? Number(options.eliminationRateMgPerHour ?? options.rateMgPerHour)
        : DEFAULT_ETHANOL_RATE_MG_PER_HR;
    return Math.max(0, doseMg - rateMgPerHr * elapsedHours);
  }

  const fallbackHl = getDefaultHalfLife(compoundName);
  const halfLifeHours = Number(options.halfLifeHours) > 0 ? Number(options.halfLifeHours) : fallbackHl;
  return doseMg * Math.pow(0.5, elapsedHours / halfLifeHours);
}

export default {
  async fetch(request, env, ctx) {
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
      if (request.method === "POST") {
        const body = await request.json();

        if (Array.isArray(body.events)) {
          const referenceTime = body.currentTime ? new Date(body.currentTime) : new Date();
          const defaultEthanolRate =
            Number(body.eliminationRateMgPerHour) > 0
              ? Number(body.eliminationRateMgPerHour)
              : DEFAULT_ETHANOL_RATE_MG_PER_HR;

          if (isNaN(referenceTime.getTime())) {
            return new Response(
              JSON.stringify({ success: false, error: "Invalid 'currentTime' ISO timestamp." }),
              { status: 400, headers: corsHeaders }
            );
          }

          let totalIntakeMg = 0;
          let totalRemainingMg = 0;
          const byCompoundRaw = {};

          const breakdown = body.events.map((event) => {
            const compoundName = (event.compound_name || "Caffeine").trim();
            const ethanol = isEthanolCompound(compoundName);
            const doseMg = Number(event.quantity_mg ?? event.doseMg ?? 0);
            const compDefaultHl = getDefaultHalfLife(compoundName);
            const halfLifeHours = Number(
              event.half_life_hours ?? event.halfLifeHours ?? body.halfLifeHours ?? compDefaultHl
            );
            const eliminationRateMgPerHour = Number(
              event.elimination_rate_mg_per_hour ??
                event.eliminationRateMgPerHour ??
                defaultEthanolRate
            );
            const consumedDate = new Date(event.consumption_time);

            if (
              isNaN(doseMg) ||
              doseMg < 0 ||
              isNaN(consumedDate.getTime()) ||
              (!ethanol && halfLifeHours <= 0) ||
              (ethanol && eliminationRateMgPerHour <= 0)
            ) {
              throw new Error(`Invalid event entry: ${JSON.stringify(event)}`);
            }

            const elapsedHours =
              (referenceTime.getTime() - consumedDate.getTime()) / (1000 * 60 * 60);
            const rawRemaining = calculateRemainingMg(doseMg, elapsedHours, compoundName, {
              halfLifeHours,
              eliminationRateMgPerHour,
            });

            if (!byCompoundRaw[compoundName]) {
              byCompoundRaw[compoundName] = {
                compound: compoundName,
                kineticsModel: ethanol ? "zero-order-linear" : "first-order-exponential",
                intakeMg: 0,
                remainingMg: 0,
                eventCount: 0,
              };
            }
            byCompoundRaw[compoundName].eventCount += 1;

            if (elapsedHours > 0) {
              totalIntakeMg += doseMg;
              totalRemainingMg += rawRemaining;
              byCompoundRaw[compoundName].intakeMg += doseMg;
              byCompoundRaw[compoundName].remainingMg += rawRemaining;
            }

            const estimatedHoursToClear = ethanol
              ? Number(Math.max(0, rawRemaining / eliminationRateMgPerHour).toFixed(2))
              : null;

            return {
              compound_name: compoundName,
              kineticsModel: ethanol ? "zero-order-linear" : "first-order-exponential",
              consumption_time: consumedDate.toISOString(),
              elapsedHours: Number(Math.max(0, elapsedHours).toFixed(4)),
              halfLifeHours: ethanol ? null : halfLifeHours,
              eliminationRateMgPerHour: ethanol ? eliminationRateMgPerHour : null,
              estimatedHoursToClear,
              doseMg: Number(doseMg.toFixed(2)),
              remainingMg: Number(rawRemaining.toFixed(2)),
              metabolizedMg: Number(Math.max(0, doseMg - rawRemaining).toFixed(2)),
            };
          });

          const byCompound = {};
          for (const [name, c] of Object.entries(byCompoundRaw)) {
            const ethanol = isEthanolCompound(name);
            const metabolizedMg = Math.max(0, c.intakeMg - c.remainingMg);
            const entry = {
              compound: name,
              kineticsModel: c.kineticsModel,
              eventCount: c.eventCount,
              intakeMg: Number(c.intakeMg.toFixed(2)),
              remainingMg: Number(c.remainingMg.toFixed(2)),
              metabolizedMg: Number(metabolizedMg.toFixed(2)),
              percentageRemaining:
                c.intakeMg > 0 ? Number(((c.remainingMg / c.intakeMg) * 100).toFixed(2)) : 0,
              unit: "mg",
            };
            if (ethanol) {
              entry.activeStandardDrinks = Number((c.remainingMg / STANDARD_DRINK_MG).toFixed(2));
              entry.hoursToClear = Number(
                Math.max(0, c.remainingMg / defaultEthanolRate).toFixed(2)
              );
            }
            byCompound[name] = entry;
          }

          const finalRemaining = Number(totalRemainingMg.toFixed(2));
          const finalIntake = Number(totalIntakeMg.toFixed(2));
          const finalMetabolized = Number(Math.max(0, totalIntakeMg - totalRemainingMg).toFixed(2));
          const percentageRemaining =
            totalIntakeMg > 0 ? Number(((totalRemainingMg / totalIntakeMg) * 100).toFixed(2)) : 0;

          return new Response(
            JSON.stringify(
              {
                success: true,
                model: "mixed-first-and-zero-order-superposition",
                evaluatedAt: referenceTime.toISOString(),
                eventCount: breakdown.length,
                byCompound,
                total: {
                  intakeMg: finalIntake,
                  remainingMg: finalRemaining,
                  metabolizedMg: finalMetabolized,
                  percentageRemaining,
                  unit: "mg",
                },
                events: breakdown,
              },
              null,
              2
            ),
            { status: 200, headers: corsHeaders }
          );
        }

        // MODE 2: Single-Dose Fallback
        const compoundName = body.compound_name || body.compound || "caffeine";
        const doseMg = Number(body.doseMg);
        const elapsedHours = Number(body.elapsedHours);
        const compDefaultHl = getDefaultHalfLife(compoundName);
        const halfLifeHours = body.halfLifeHours !== undefined ? Number(body.halfLifeHours) : compDefaultHl;
        const eliminationRateMgPerHour =
          body.eliminationRateMgPerHour !== undefined
            ? Number(body.eliminationRateMgPerHour)
            : DEFAULT_ETHANOL_RATE_MG_PER_HR;
        const ethanol = isEthanolCompound(compoundName);

        if (
          isNaN(doseMg) ||
          isNaN(elapsedHours) ||
          doseMg < 0 ||
          (!ethanol && (isNaN(halfLifeHours) || halfLifeHours <= 0)) ||
          (ethanol && (isNaN(eliminationRateMgPerHour) || eliminationRateMgPerHour <= 0))
        ) {
          return new Response(
            JSON.stringify({
              success: false,
              error: "Provide an 'events' array OR valid 'doseMg' and 'elapsedHours'.",
            }),
            { status: 400, headers: corsHeaders }
          );
        }

        const rawRemaining = calculateRemainingMg(doseMg, elapsedHours, compoundName, {
          halfLifeHours,
          eliminationRateMgPerHour,
        });

        return new Response(
          JSON.stringify(
            {
              success: true,
              compound: compoundName,
              model: ethanol ? "zero-order-linear-ethanol" : "first-order-simple-decay",
              input: {
                doseMg,
                elapsedHours,
                halfLifeHours: ethanol ? null : halfLifeHours,
                eliminationRateMgPerHour: ethanol ? eliminationRateMgPerHour : null,
              },
              result: {
                remainingMg: Number(rawRemaining.toFixed(2)),
                metabolizedMg: Number(Math.max(0, doseMg - rawRemaining).toFixed(2)),
                percentageRemaining: doseMg > 0 ? Number(((rawRemaining / doseMg) * 100).toFixed(2)) : 0,
                hoursToClear: ethanol
                  ? Number(Math.max(0, rawRemaining / eliminationRateMgPerHour).toFixed(2))
                  : null,
                unit: "mg",
              },
              timestamp: new Date().toISOString(),
            },
            null,
            2
          ),
          { status: 200, headers: corsHeaders }
        );
      }

      return new Response(
        JSON.stringify({ success: false, error: "Method not allowed. Use POST." }),
        { status: 405, headers: corsHeaders }
      );
    } catch (err) {
      return new Response(
        JSON.stringify({
          success: false,
          error: "Malformed request payload.",
          details: err.message,
        }),
        { status: 400, headers: corsHeaders }
      );
    }
  },
};