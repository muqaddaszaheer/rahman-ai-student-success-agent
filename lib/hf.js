
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";

const GEMINI_MODEL =
  process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

const GEMINI_API_URL =
  `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

const MAX_RETRIES = 2;

class HFConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "HFConfigError";
  }
}

class HFRequestError extends Error {
  constructor(message) {
    super(message);
    this.name = "HFRequestError";
  }
}

class HFParseError extends Error {
  constructor(message) {
    super(message);
    this.name = "HFParseError";
  }
}

function ensureApiKey() {
  if (!GEMINI_API_KEY.trim()) {
    throw new HFConfigError(
      "GEMINI_API_KEY is missing. Add it to Vercel Environment Variables."
    );
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cleanText(text) {
  return typeof text === "string" ? text.trim() : "";
}

function removeMarkdownCodeFence(text) {
  return cleanText(text)
    .replace(/^```(?:json|javascript)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
}

function extractJson(text) {
  const cleaned = removeMarkdownCodeFence(text);

  if (!cleaned) return "";

  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");

  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return cleaned.slice(firstBrace, lastBrace + 1).trim();
  }

  const firstBracket = cleaned.indexOf("[");
  const lastBracket = cleaned.lastIndexOf("]");

  if (firstBracket !== -1 && lastBracket > firstBracket) {
    return cleaned.slice(firstBracket, lastBracket + 1).trim();
  }

  return cleaned;
}

function extractResponseText(data) {
  const candidate = data?.candidates?.[0];
  const parts = candidate?.content?.parts;

  const text = Array.isArray(parts)
    ? parts.map((part) => part?.text || "").join("").trim()
    : "";

  const finishReason = candidate?.finishReason || "unknown";

  if (!text) {
    throw new HFRequestError(
      `Gemini returned no usable response. Finish reason: ${finishReason}.`
    );
  }

  if (finishReason === "MAX_TOKENS") {
    throw new HFRequestError(
      "Gemini response reached its output token limit."
    );
  }

  return text;
}

function isRetryableStatus(status) {
  return (
    status === 408 ||
    status === 429 ||
    status >= 500
  );
}

async function callGemini({
  systemInstruction = "",
  prompt = "",
  maxTokens = 4096,
  temperature = 0.2,
  jsonMode = false
}) {
  ensureApiKey();

  const body = {
    contents: [
      {
        role: "user",
        parts: [{ text: String(prompt).trim() }]
      }
    ],
    generationConfig: {
      maxOutputTokens: Math.max(1000, Number(maxTokens) || 4096),
      temperature: Math.max(
        0,
        Math.min(1, Number(temperature) || 0.2)
      )
    }
  };

  if (String(systemInstruction).trim()) {
    body.systemInstruction = {
      parts: [{ text: String(systemInstruction).trim() }]
    };
  }

  if (jsonMode) {
    body.generationConfig.responseMimeType = "application/json";
  }

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    let response;

    try {
      response = await fetch(
        `${GEMINI_API_URL}?key=${encodeURIComponent(GEMINI_API_KEY.trim())}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body)
        }
      );
    } catch (error) {
      if (attempt < MAX_RETRIES) {
        await sleep(1000 * (attempt + 1));
        continue;
      }

      throw new HFRequestError(
        `Could not connect to Gemini after retries: ${error?.message || "Network error."}`
      );
    }

    let data;

    try {
      data = await response.json();
    } catch {
      if (isRetryableStatus(response.status) && attempt < MAX_RETRIES) {
        await sleep(1000 * (attempt + 1));
        continue;
      }

      throw new HFRequestError(
        `Gemini returned an invalid response. HTTP ${response.status}.`
      );
    }

    if (response.ok) {
      return extractResponseText(data);
    }

    const message =
      data?.error?.message ||
      `Gemini API request failed with HTTP ${response.status}.`;

    if (isRetryableStatus(response.status) && attempt < MAX_RETRIES) {
      const retryAfter = Number(response.headers.get("retry-after"));
      const delay = retryAfter > 0
        ? Math.min(retryAfter * 1000, 10000)
        : 1000 * (attempt + 1);

      console.warn(
        `Gemini temporary error ${response.status}. Retrying (${attempt + 1}/${MAX_RETRIES})...`
      );

      await sleep(delay);
      continue;
    }

    throw new HFRequestError(
      `Gemini API error (HTTP ${response.status}): ${message}`
    );
  }

  throw new HFRequestError("Gemini request failed after retries.");
}

async function generateJSON(systemInstruction, prompt, options = {}) {
  const maxTokens = Math.max(
    3000,
    Number(options.maxTokens) || 5000
  );

  const temperature =
    Number.isFinite(Number(options.temperature))
      ? Number(options.temperature)
      : 0.15;

  const text = await callGemini({
    systemInstruction,
    prompt,
    maxTokens,
    temperature,
    jsonMode: true
  });

  const cleaned = extractJson(text);

  if (!cleaned) {
    throw new HFParseError("Gemini returned an empty JSON response.");
  }

  try {
    return JSON.parse(cleaned);
  } catch (error) {
    throw new HFParseError(
      `Gemini returned invalid JSON: ${error.message}`
    );
  }
}

async function generateText(systemInstruction, prompt, options = {}) {
  return callGemini({
    systemInstruction,
    prompt,
    maxTokens: Math.max(
      1000,
      Number(options.maxTokens) || 2000
    ),
    temperature: Number.isFinite(Number(options.temperature))
      ? Number(options.temperature)
      : 0.35,
    jsonMode: false
  });
}

console.log(`Gemini AI configured with model: ${GEMINI_MODEL}`);

module.exports = {
  HF_MODEL: GEMINI_MODEL,
  HFConfigError,
  HFRequestError,
  HFParseError,
  generateJSON,
  generateText
};
