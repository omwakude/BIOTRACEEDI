async function hashPassword(password) {
  const data = new TextEncoder().encode(password);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function authenticateUser(db, username, password) {
  const incomingHash = await hashPassword(password);
  const existingUser = await db
    .prepare(`SELECT username, password_hash FROM users WHERE username = ?`)
    .bind(username)
    .first();

  if (!existingUser) {
    await db
      .prepare(`INSERT INTO users (username, password_hash) VALUES (?, ?)`)
      .bind(username, incomingHash)
      .run();
    return { valid: true, isNewUser: true };
  }

  if (existingUser.password_hash !== incomingHash) {
    return { valid: false, isNewUser: false };
  }

  return { valid: true, isNewUser: false };
}

export default {
  async fetch(request, env) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Password",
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

      // GET /?username=om_wakude (with X-Password header or ?password=...)
      if (request.method === "GET") {
        const username = url.searchParams.get("username")?.trim();
        const password = request.headers.get("X-Password") || url.searchParams.get("password");

        if (!username || !password) {
          return new Response(
            JSON.stringify({ success: false, error: "'username' and 'password' are required." }),
            { status: 400, headers: corsHeaders }
          );
        }

        const auth = await authenticateUser(env.DB, username, password);
        if (!auth.valid) {
          return new Response(
            JSON.stringify({ success: false, error: "Invalid password for this username." }),
            { status: 401, headers: corsHeaders }
          );
        }

        const { results } = await env.DB.prepare(
          `SELECT id, username, consumption_time, compound_name, quantity_mg, created_at
           FROM consumption_events
           WHERE username = ?
           ORDER BY consumption_time ASC`
        )
          .bind(username)
          .all();

        return new Response(
          JSON.stringify({
            success: true,
            username,
            isNewUser: auth.isNewUser,
            eventCount: results.length,
            events: results,
          }),
          { status: 200, headers: corsHeaders }
        );
      }

      // POST -> Expects { username, password, events: [{ consumption_time, compound_name, quantity_mg }] }
      if (request.method === "POST") {
        const { username, password, events } = await request.json();
        const cleanUsername = username?.trim();

        if (!cleanUsername || !password) {
          return new Response(
            JSON.stringify({ success: false, error: "'username' and 'password' are required." }),
            { status: 400, headers: corsHeaders }
          );
        }

        const auth = await authenticateUser(env.DB, cleanUsername, password);
        if (!auth.valid) {
          return new Response(
            JSON.stringify({ success: false, error: "Invalid password for this username." }),
            { status: 401, headers: corsHeaders }
          );
        }

        if (!Array.isArray(events) || events.length === 0) {
          return new Response(
            JSON.stringify({ success: false, error: "Provide a non-empty 'events' array." }),
            { status: 400, headers: corsHeaders }
          );
        }

        const stmt = env.DB.prepare(
          `INSERT INTO consumption_events (username, consumption_time, compound_name, quantity_mg)
           VALUES (?, ?, ?, ?)`
        );

        const batch = events.map((ev) => {
          const doseMg = Number(ev.quantity_mg);
          if (!ev.consumption_time || !ev.compound_name || isNaN(doseMg)) {
            throw new Error(`Invalid event item: ${JSON.stringify(ev)}`);
          }
          return stmt.bind(cleanUsername, ev.consumption_time, ev.compound_name, doseMg);
        });

        await env.DB.batch(batch);

        const { results: allEvents } = await env.DB.prepare(
          `SELECT id, username, consumption_time, compound_name, quantity_mg, created_at
           FROM consumption_events
           WHERE username = ?
           ORDER BY consumption_time ASC`
        )
          .bind(cleanUsername)
          .all();

        return new Response(
          JSON.stringify({
            success: true,
            username: cleanUsername,
            insertedCount: events.length,
            events: allEvents,
          }),
          { status: 200, headers: corsHeaders }
        );
      }

      // DELETE /?username=om_wakude (with X-Password header or ?password=...)
      if (request.method === "DELETE") {
        const username = url.searchParams.get("username")?.trim();
        const password = request.headers.get("X-Password") || url.searchParams.get("password");

        if (!username || !password) {
          return new Response(
            JSON.stringify({ success: false, error: "'username' and 'password' are required." }),
            { status: 400, headers: corsHeaders }
          );
        }

        const auth = await authenticateUser(env.DB, username, password);
        if (!auth.valid) {
          return new Response(
            JSON.stringify({ success: false, error: "Invalid password for this username." }),
            { status: 401, headers: corsHeaders }
          );
        }

        await env.DB.prepare(`DELETE FROM consumption_events WHERE username = ?`)
          .bind(username)
          .run();

        return new Response(
          JSON.stringify({ success: true, deletedFor: username }),
          { status: 200, headers: corsHeaders }
        );
      }

      return new Response(
        JSON.stringify({ success: false, error: "Method Not Allowed. Use GET, POST, or DELETE." }),
        { status: 405, headers: corsHeaders }
      );
    } catch (err) {
      return new Response(
        JSON.stringify({ success: false, error: err.message }),
        { status: 500, headers: corsHeaders }
      );
    }
  },
};