function calculateSimpleDecay(doseMg, elapsedHours, halfLifeHours = 5) {
  if (elapsedHours <= 0) return 0;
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

        // MODE 1: Overlapping Events Array (Superposition)
        // Expects: { events: [{ consumption_time, compound_name, quantity_mg }], currentTime?: ISOString, halfLifeHours?: number }
        if (Array.isArray(body.events)) {
          const referenceTime = body.currentTime ? new Date(body.currentTime) : new Date();
          const defaultHalfLife = Number(body.halfLifeHours) > 0 ? Number(body.halfLifeHours) : 5;

          if (isNaN(referenceTime.getTime())) {
            return new Response(
              JSON.stringify({ success: false, error: "Invalid 'currentTime' ISO timestamp." }),
              { status: 400, headers: corsHeaders }
            );
          }

          let totalIntakeMg = 0;
          let totalRemainingMg = 0;

          const breakdown = body.events.map((event) => {
            const doseMg = Number(event.quantity_mg ?? event.doseMg ?? 0);
            const halfLifeHours = Number(event.half_life_hours ?? event.halfLifeHours ?? defaultHalfLife);
            const consumedDate = new Date(event.consumption_time);

            if (isNaN(doseMg) || doseMg < 0 || isNaN(consumedDate.getTime()) || halfLifeHours <= 0) {
              throw new Error(`Invalid event entry: ${JSON.stringify(event)}`);
            }

            // Future events (elapsedHours <= 0) contribute 0 active mg right now
            const elapsedHours = (referenceTime.getTime() - consumedDate.getTime()) / (1000 * 60 * 60);
            const rawRemaining = calculateSimpleDecay(doseMg, elapsedHours, halfLifeHours);

            if (elapsedHours > 0) {
              totalIntakeMg += doseMg;
              totalRemainingMg += rawRemaining;
            }

            return {
              compound_name: event.compound_name || "Caffeine",
              consumption_time: consumedDate.toISOString(),
              elapsedHours: Number(Math.max(0, elapsedHours).toFixed(4)),
              halfLifeHours,
              doseMg: Number(doseMg.toFixed(2)),
              remainingMg: Number(rawRemaining.toFixed(2)),
              metabolizedMg: Number(Math.max(0, doseMg - rawRemaining).toFixed(2)),
            };
          });

          const finalRemaining = Number(totalRemainingMg.toFixed(2));
          const finalIntake = Number(totalIntakeMg.toFixed(2));
          const finalMetabolized = Number(Math.max(0, totalIntakeMg - totalRemainingMg).toFixed(2));
          const percentageRemaining =
            totalIntakeMg > 0 ? Number(((totalRemainingMg / totalIntakeMg) * 100).toFixed(2)) : 0;

          return new Response(
            JSON.stringify(
              {
                success: true,
                model: "first-order-superposition-decay",
                evaluatedAt: referenceTime.toISOString(),
                eventCount: breakdown.length,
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

        // MODE 2: Legacy Single-Dose Fallback
        const doseMg = Number(body.doseMg);
        const elapsedHours = Number(body.elapsedHours);
        const halfLifeHours = body.halfLifeHours !== undefined ? Number(body.halfLifeHours) : 5;

        if (isNaN(doseMg) || isNaN(elapsedHours) || isNaN(halfLifeHours) || doseMg < 0 || halfLifeHours <= 0) {
          return new Response(
            JSON.stringify({
              success: false,
              error: "Provide an 'events' array OR valid 'doseMg' and 'elapsedHours'.",
            }),
            { status: 400, headers: corsHeaders }
          );
        }

        const rawRemaining = calculateSimpleDecay(doseMg, elapsedHours, halfLifeHours);
        return new Response(
          JSON.stringify(
            {
              success: true,
              compound: "caffeine",
              model: "first-order-simple-decay",
              input: { doseMg, elapsedHours, halfLifeHours },
              result: {
                remainingMg: Number(rawRemaining.toFixed(2)),
                metabolizedMg: Number(Math.max(0, doseMg - rawRemaining).toFixed(2)),
                percentageRemaining: doseMg > 0 ? Number(((rawRemaining / doseMg) * 100).toFixed(2)) : 0,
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