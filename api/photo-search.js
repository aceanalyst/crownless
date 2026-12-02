// CROWNLESS photo search: reads a customer-uploaded product photo with
// Google Gemini vision and returns a small JSON description of the item,
// which the homepage search overlay matches against the live catalogue.
// The image is never logged or stored. The API key comes from the
// GEMINI_API_KEY environment variable on the Vercel project; without it
// the endpoint answers 501 { "error": "not_configured" }.

var MAX_BYTES = 5 * 1024 * 1024;

var PROMPT = [
  "You are the visual search assistant for an online fashion store.",
  "Look at the photo and identify the single main fashion item in it.",
  "Reply with ONLY a JSON object, no markdown, no extra words, in exactly this shape:",
  '{"type": "boots", "gender": "men", "colours": ["black"], "keywords": ["platform", "ankle", "leather"], "description": "Black platform ankle boots"}',
  'The "type" value must be one of: boots, sneakers, loafers, slides, sandals, mules, clogs, dress shoes, heels, shirt, tee, polo, joggers, jeans, jacket, 2-piece set, dress, hat, other.',
  'The "gender" value must be one of: men, women, unisex.',
  '"colours" is a list of 1-3 simple colour words (black, white, brown, grey, blue, red, green, beige, pink, orange, gold, silver, cream, tan).',
  '"keywords" is a list of 3-6 short words a shopper would type to find this item (style, material, pattern, brand look).',
  '"description" is one short sentence describing the item, starting with its colour and type.'
].join("\n");

function send(res, status, obj) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(obj));
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return send(res, 405, { error: "method_not_allowed" });
  }

  var key = process.env.GEMINI_API_KEY;
  if (!key) {
    return send(res, 501, { error: "not_configured" });
  }

  var body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch (e) { body = null; }
  }
  if (body && body.debug === "gen") {
    var gmodel = typeof body.model === "string" ? body.model : "gemini-2.5-flash";
    try {
      var gr = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + gmodel + ":generateContent", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({ contents: [{ parts: [{ text: "Say OK" }] }] })
      });
      var gt = await gr.text();
      return send(res, 200, { status: gr.status, body: gt.slice(0, 400) });
    } catch (e) {
      return send(res, 502, { error: "debug_failed" });
    }
  }
  if (body && body.debug === "list_models") {
    try {
      var mr = await fetch("https://generativelanguage.googleapis.com/v1beta/models", {
        headers: { "x-goog-api-key": key }
      });
      var mj = await mr.json();
      var names = [];
      if (mj && Array.isArray(mj.models)) {
        for (var k = 0; k < mj.models.length; k++) {
          var meth = mj.models[k].supportedGenerationMethods || [];
          if (meth.indexOf("generateContent") !== -1) names.push(mj.models[k].name);
        }
      }
      return send(res, 200, { status: mr.status, models: names.slice(0, 80) });
    } catch (e) {
      return send(res, 502, { error: "debug_failed" });
    }
  }
  if (!body || typeof body.image !== "string") {
    return send(res, 400, { error: "bad_request" });
  }

  var m = body.image.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!m) {
    return send(res, 400, { error: "bad_image" });
  }
  var data = m[2].replace(/\s+/g, "");
  var approxBytes = Math.floor(data.length * 3 / 4);
  if (approxBytes > MAX_BYTES) {
    return send(res, 413, { error: "too_large" });
  }
  var mime = "image/" + m[1];

  var payload = {
    contents: [{
      parts: [
        { text: PROMPT },
        { inlineData: { mimeType: mime, data: data } }
      ]
    }],
    generationConfig: { temperature: 0.1, responseMimeType: "application/json" }
  };

  var MODELS = ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-1.5-flash"];
  var upstream = null;
  var lastStatus = 0;
  var lastError = "";
  for (var mi = 0; mi < MODELS.length; mi++) {
    try {
      upstream = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + MODELS[mi] + ":generateContent", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify(payload)
      });
    } catch (e) {
      return send(res, 502, { error: "lookup_failed" });
    }
    if (upstream.ok) break;
    lastStatus = upstream.status;
    try {
      var errText = await upstream.text();
      var mm = errText.match(/"message"\s*:\s*"([^"]{1,240})"/);
      lastError = mm ? mm[1] : errText.slice(0, 200);
    } catch (e2) { lastError = ""; }
    upstream = null;
    if (lastStatus !== 404) break;
  }
  if (!upstream) {
    return send(res, 502, { error: "lookup_failed", upstream_status: lastStatus, upstream_error: lastError });
  }

  var text = "";
  try {
    var json = await upstream.json();
    var parts = json.candidates[0].content.parts;
    for (var i = 0; i < parts.length; i++) {
      if (parts[i].text) text += parts[i].text;
    }
  } catch (e) {
    return send(res, 502, { error: "lookup_failed" });
  }

  var cleaned = text.replace(/```json/gi, "").replace(/```/g, "").trim();
  var parsed = null;
  try { parsed = JSON.parse(cleaned); } catch (e) {
    var start = cleaned.indexOf("{");
    var end = cleaned.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try { parsed = JSON.parse(cleaned.slice(start, end + 1)); } catch (e2) { parsed = null; }
    }
  }
  if (!parsed || typeof parsed !== "object") {
    return send(res, 502, { error: "lookup_failed" });
  }

  function strList(v, max) {
    if (!Array.isArray(v)) return [];
    return v.filter(function (x) { return typeof x === "string" && x.trim() !== ""; })
      .map(function (x) { return x.trim().toLowerCase(); }).slice(0, max);
  }

  return send(res, 200, {
    type: typeof parsed.type === "string" ? parsed.type.toLowerCase() : "other",
    gender: typeof parsed.gender === "string" ? parsed.gender.toLowerCase() : "unisex",
    colours: strList(parsed.colours, 3),
    keywords: strList(parsed.keywords, 6),
    description: typeof parsed.description === "string" ? parsed.description : ""
  });
};

// Activated 2026-12-02: GEMINI_API_KEY set on the Vercel project (Production).
