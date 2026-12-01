export default {
  async fetch(request, env) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Content-Type": "application/json",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    if (request.method !== "POST") {
      return new Response(JSON.stringify({ error: "Method Not Allowed. Use POST." }), {
        status: 405,
        headers: corsHeaders,
      });
    }

    try {
      if (!env.GEMINI_API_KEY) {
        throw new Error("GEMINI_API_KEY secret is not configured in Cloudflare Worker.");
      }

      const { text, imageBase64, mimeType, currentTime } = await request.json();

      if (!text && !imageBase64) {
        return new Response(JSON.stringify({ error: "Provide 'text' or 'imageBase64'." }), {
          status: 400,
          headers: corsHeaders,
        });
      }

      const referenceTime = currentTime || new Date().toISOString();

      const parts = [
        {
          text: `Extract every consumed substance/compound from the user's text and/or image.
Rules:
1. Convert all quantities strictly to milligrams (mg) of the active compound:
   - Caffeine: 1g = 1000mg; standard espresso shot = 63mg; 1 cup brewed coffee = 95mg; 250ml Red Bull = 80mg. Standardize compound_name to "Caffeine".
   - Ethanol (for any alcoholic drink: beer, wine, spirits/shots, cocktails): report pure ethanol mass in mg using standard drink ~ 14g pure ethanol = 14000mg (scale proportionally if volume/ABV is specified). Standardize compound_name to "Ethanol".
   - Acetaminophen / Paracetamol (e.g., paracetamol, acetaminophen, Tylenol, Dolo, Crocin): report active mg (e.g., 500mg or 650mg tablet). Standardize compound_name to "Acetaminophen".
   - Ibuprofen (e.g., ibuprofen, Advil, Motrin, Brufen): report active mg (e.g., 200mg or 400mg tablet). Standardize compound_name to "Ibuprofen".
   - Other compounds (e.g., Melatonin): convert to mg.
2. Resolve relative times ("2 hours ago", "this morning at 8am") using Reference Current Time: ${referenceTime}. Return valid ISO 8601 UTC timestamps.
3. If no time is mentioned, default to Reference Current Time: ${referenceTime}.

User Input: ${text || "Analyze the attached image for consumed substances and doses."}`,
        },
      ];

      if (imageBase64 && mimeType) {
        parts.push({
          inline_data: {
            mime_type: mimeType,
            data: imageBase64,
          },
        });
      }

      const responseSchema = {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            consumption_time: {
              type: "STRING",
              description: "ISO 8601 timestamp (e.g., 2026-12-01T15:30:00Z)",
            },
            compound_name: {
              type: "STRING",
              description: "Standardized compound name (e.g., Caffeine, Ethanol, Acetaminophen, Ibuprofen, Melatonin)",
            },
            quantity_mg: {
              type: "NUMBER",
              description: "Dose in milligrams (mg)",
            },
          },
          required: ["consumption_time", "compound_name", "quantity_mg"],
        },
      };

      const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${env.GEMINI_API_KEY}`;

      const geminiResponse = await fetch(geminiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: {
            responseMimeType: "application/json",
            responseSchema,
            temperature: 0.1,
          },
        }),
      });

      if (!geminiResponse.ok) {
        const errBody = await geminiResponse.text();
        throw new Error(`Gemini API Error (${geminiResponse.status}): ${errBody}`);
      }

      const geminiData = await geminiResponse.json();
      const structuredJsonText = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || "[]";

      return new Response(structuredJsonText, {
        status: 200,
        headers: corsHeaders,
      });
    } catch (error) {
      return new Response(JSON.stringify({ error: error.message }), {
        status: 500,
        headers: corsHeaders,
      });
    }
  },
};