import http from "node:http";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.join(__dirname, "public");

loadDotEnv(path.join(__dirname, ".env"));

const PORT = Number(process.env.PORT || 3000);
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-4o-mini";
const OLLAMA_BASE_URL = process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434";
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || "qwen2.5-coder:7b";
const DEFAULT_LLM_PROVIDER = process.env.LLM_PROVIDER || "ollama";
const SUPPORTED_LANGUAGES = ["Python", "C#"];
const MAX_TURNS = 10;
const MAX_DURATION_MS = 10 * 60 * 1000;

const sessions = new Map();

const questionBank = [
  {
    id: "two-sum",
    title: "Two Sum",
    difficulty: "Easy",
    topic: "Arrays + Hash Map",
    prompt:
      "Given an integer array nums and an integer target, return indices of the two numbers such that they add up to target. Assume exactly one solution exists and you may not use the same element twice.",
    constraints: [
      "2 <= nums.length <= 10^4",
      "-10^9 <= nums[i], target <= 10^9",
    ],
    example: {
      input: "nums = [2,7,11,15], target = 9",
      output: "[0,1]",
    },
    hints: [
      "Brute force is O(n^2). Can you do better with extra space?",
      "Store previously seen values and their indices.",
    ],
    tests: [
      { input: { nums: [2, 7, 11, 15], target: 9 }, expected: [0, 1] },
      { input: { nums: [3, 2, 4], target: 6 }, expected: [1, 2] },
      { input: { nums: [3, 3], target: 6 }, expected: [0, 1] },
    ],
  },
  {
    id: "valid-parentheses",
    title: "Valid Parentheses",
    difficulty: "Easy",
    topic: "Stack",
    prompt:
      "Given a string s containing just the characters '(', ')', '{', '}', '[' and ']', determine if the input string is valid.",
    constraints: ["1 <= s.length <= 10^4", "s consists of brackets only"],
    example: { input: "s = '()[]{}'", output: "true" },
    hints: [
      "What data structure fits matching open and close tokens in reverse order?",
      "Map each closing bracket to its opening pair.",
    ],
    tests: [
      { input: { s: "()[]{}" }, expected: true },
      { input: { s: "(]" }, expected: false },
      { input: { s: "([{}])" }, expected: true },
    ],
  },
  {
    id: "max-subarray",
    title: "Maximum Subarray",
    difficulty: "Medium",
    topic: "Dynamic Programming",
    prompt:
      "Given an integer array nums, find the contiguous subarray with the largest sum, and return its sum.",
    constraints: ["1 <= nums.length <= 10^5", "-10^4 <= nums[i] <= 10^4"],
    example: { input: "nums = [-2,1,-3,4,-1,2,1,-5,4]", output: "6" },
    hints: [
      "At each index, decide whether to extend previous subarray or start fresh.",
      "Track both current best ending here and global best.",
    ],
    tests: [
      { input: { nums: [-2, 1, -3, 4, -1, 2, 1, -5, 4] }, expected: 6 },
      { input: { nums: [1] }, expected: 1 },
      { input: { nums: [5, 4, -1, 7, 8] }, expected: 23 },
    ],
  },
];

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "GET" && req.url === "/api/models") {
      const models = await listOllamaModels();
      return sendJson(res, 200, { models });
    }

    if (req.method === "POST" && req.url === "/api/session") {
      const body = await readJson(req);
      const session = createSession(body || {});
      return sendJson(res, 200, {
        sessionId: session.id,
        greeting: session.messages[0],
        model: session.model,
        provider: session.provider,
        aiEnabled: session.provider !== "fallback",
        expiresAt: session.expiresAt,
      });
    }

    if (req.method === "POST" && req.url === "/api/session/timeout") {
      const body = await readJson(req);
      const sessionId = String(body?.sessionId || "");
      if (!sessionId || !sessions.has(sessionId)) {
        return sendJson(res, 400, { error: "Invalid session. Start a new interview." });
      }
      const session = sessions.get(sessionId);
      const finalized = finalizeTimedOutSession(session);
      return sendJson(res, 200, finalized);
    }

    if (req.method === "POST" && req.url === "/api/session/end") {
      const body = await readJson(req);
      const sessionId = String(body?.sessionId || "");
      if (!sessionId || !sessions.has(sessionId)) {
        return sendJson(res, 400, { error: "Invalid session. Start a new interview." });
      }
      const session = sessions.get(sessionId);
      const finalized = finalizeEndedSession(session);
      return sendJson(res, 200, finalized);
    }

    if (req.method === "POST" && req.url === "/api/interview") {
      const body = await readJson(req);
      const result = await handleInterviewTurn(body || {});
      return sendJson(res, 200, result);
    }

    if (req.method === "POST" && req.url === "/api/interview/stream") {
      const body = await readJson(req);
      return streamInterviewTurn(body || {}, res);
    }

    if (req.method === "GET") {
      return serveStatic(req, res);
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (error) {
    console.error(error);
    sendJson(res, 500, { error: error.message || "Internal server error" });
  }
});

server.listen(PORT, () => {
  console.log(`AI interview prep app running at http://localhost:${PORT}`);
});

async function handleInterviewTurn({ sessionId, message, code }) {
  if (!sessionId || !sessions.has(sessionId)) {
    throw new Error("Invalid session. Start a new interview.");
  }
  const session = sessions.get(sessionId);
  if (session.finished) {
    return {
      reply: "This interview is already complete. Start a new one to continue practicing.",
      completed: true,
      feedback: session.feedback,
      turnCount: session.turnCount,
    };
  }
  if (isSessionExpired(session)) {
    return finalizeTimedOutSession(session);
  }

  const userMessage = String(message || "").trim();
  if (!userMessage) {
    throw new Error("Message is required.");
  }
  const unsupportedMention = detectUnsupportedLanguageMention(userMessage);
  if (unsupportedMention) {
    const reply =
      `I currently support only ${SUPPORTED_LANGUAGES.join(" and ")} for this mock interview. ` +
      `You mentioned ${unsupportedMention}. Please pick Python or C# and continue.`;
    session.messages.push({ role: "user", content: userMessage, at: new Date().toISOString() });
    session.messages.push({ role: "assistant", content: reply, at: new Date().toISOString() });
    return { reply, completed: false, turnCount: session.turnCount };
  }

  session.turnCount += 1;
  session.lastCode = String(code || "");
  session.messages.push({ role: "user", content: userMessage, at: new Date().toISOString() });
  updateEvaluationFromTurn(session, { userMessage, code: session.lastCode });
  const userRequestedFinish = /\b(done|finish|end interview|wrap up|conclude)\b/i.test(userMessage);

  let aiReply;
  if (session.provider === "openai") {
    aiReply = await generateOpenAIInterviewerTurn(session);
  } else if (session.provider === "ollama") {
    aiReply = await generateOllamaInterviewerTurn(session);
  } else {
    aiReply = generateFallbackInterviewerTurn(session);
  }

  session.messages.push({ role: "assistant", content: aiReply.reply, at: new Date().toISOString() });

  if (aiReply.completed || userRequestedFinish || session.turnCount >= MAX_TURNS) {
    session.finished = true;
    session.feedback = aiReply.feedback || buildHeuristicFeedback(session);
    return {
      reply: aiReply.reply,
      completed: true,
      feedback: session.feedback,
      turnCount: session.turnCount,
    };
  }

  return {
    reply: aiReply.reply,
    completed: false,
    turnCount: session.turnCount,
  };
}

async function streamInterviewTurn({ sessionId, message, code }, res) {
  if (!sessionId || !sessions.has(sessionId)) {
    return sendJson(res, 400, { error: "Invalid session. Start a new interview." });
  }

  const session = sessions.get(sessionId);
  if (session.finished) {
    return sendJson(res, 400, { error: "This interview is already complete. Start a new one." });
  }
  if (isSessionExpired(session)) {
    const finalized = finalizeTimedOutSession(session);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(`data: ${JSON.stringify({ type: "done", ...finalized })}\n\n`);
    return res.end();
  }

  const userMessage = String(message || "").trim();
  if (!userMessage) {
    return sendJson(res, 400, { error: "Message is required." });
  }
  const unsupportedMention = detectUnsupportedLanguageMention(userMessage);
  if (unsupportedMention) {
    const reply =
      `I currently support only ${SUPPORTED_LANGUAGES.join(" and ")} for this mock interview. ` +
      `You mentioned ${unsupportedMention}. Please pick Python or C# and continue.`;
    session.messages.push({ role: "user", content: userMessage, at: new Date().toISOString() });
    session.messages.push({ role: "assistant", content: reply, at: new Date().toISOString() });
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(`data: ${JSON.stringify({ type: "done", reply, completed: false, feedback: null, turnCount: session.turnCount })}\n\n`);
    return res.end();
  }

  session.turnCount += 1;
  session.lastCode = String(code || "");
  session.messages.push({ role: "user", content: userMessage, at: new Date().toISOString() });
  updateEvaluationFromTurn(session, { userMessage, code: session.lastCode });

  const userRequestedFinish = /\b(done|finish|end interview|wrap up|conclude)\b/i.test(userMessage);
  const maxTurnsReached = session.turnCount >= MAX_TURNS;

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.write(":\n\n");

  if (session.provider !== "ollama") {
    const nonStreamReply = session.provider === "openai"
      ? await generateOpenAIInterviewerTurn(session)
      : generateFallbackInterviewerTurn(session);
    return finalizeStreamReply({ session, aiReply: nonStreamReply, userRequestedFinish, maxTurnsReached, res });
  }

  try {
    const modelPrompt = buildModelPrompt(session);
    const response = await fetch(`${OLLAMA_BASE_URL}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: session.model || OLLAMA_MODEL,
        messages: modelPrompt,
        stream: true,
        options: { temperature: 0.4 },
      }),
    });

    if (!response.ok || !response.body) {
      const errText = await response.text();
      const providerErr = providerErrorReply("ollama", session.model, errText || "No response body.");
      return finalizeStreamReply({ session, aiReply: providerErr, userRequestedFinish, maxTurnsReached, res });
    }

    const decoder = new TextDecoder();
    let buffer = "";
    let fullReply = "";

    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) {
          let parsed;
          try {
            parsed = JSON.parse(line);
          } catch {
            parsed = null;
          }
          if (parsed?.message?.content) {
            const token = String(parsed.message.content);
            fullReply += token;
            res.write(`data: ${JSON.stringify({ type: "token", token })}\n\n`);
          }
          if (parsed?.error) {
            const providerErr = providerErrorReply("ollama", session.model, parsed.error);
            return finalizeStreamReply({ session, aiReply: providerErr, userRequestedFinish, maxTurnsReached, res });
          }
        }
        idx = buffer.indexOf("\n");
      }
    }

    const aiReply = coerceInterviewerReply(fullReply, session);
    return finalizeStreamReply({ session, aiReply, userRequestedFinish, maxTurnsReached, res });
  } catch (error) {
    const providerErr = providerErrorReply("ollama", session.model, error?.message || String(error));
    return finalizeStreamReply({ session, aiReply: providerErr, userRequestedFinish, maxTurnsReached, res });
  }
}

function finalizeStreamReply({ session, aiReply, userRequestedFinish, maxTurnsReached, res }) {
  session.messages.push({ role: "assistant", content: aiReply.reply, at: new Date().toISOString() });

  const completed = Boolean(aiReply.completed || userRequestedFinish || maxTurnsReached);
  let feedback;
  if (completed) {
    session.finished = true;
    feedback = aiReply.feedback || buildHeuristicFeedback(session);
    session.feedback = feedback;
  }

  res.write(`data: ${JSON.stringify({
    type: "done",
    reply: aiReply.reply,
    completed,
    feedback: feedback || null,
    turnCount: session.turnCount,
  })}\n\n`);
  res.end();
}

function createSession({ experience = "", preferredLanguage = "Python", topic = "coding-patterns", provider = "auto", model = "" }) {
  const id = randomUUID();
  const question = questionBank[Math.floor(Math.random() * questionBank.length)];
  const providerConfig = resolveProviderConfig({ provider, model });
  const greetingText =
    "Hello, I am your AI interviewer. We will run a LeetCode-style mock interview. " +
    "Share your experience level and preferred language, then I will adapt the guidance.";

  const session = {
    id,
    topic,
    experience: String(experience).trim(),
    preferredLanguage: normalizePreferredLanguage(preferredLanguage),
    provider: providerConfig.provider,
    model: providerConfig.model,
    question,
    turnCount: 0,
    finished: false,
    lastCode: "",
    feedback: null,
    evaluation: createInitialEvaluation(),
    startedAt: Date.now(),
    expiresAt: new Date(Date.now() + MAX_DURATION_MS).toISOString(),
    messages: [{ role: "assistant", content: greetingText, at: new Date().toISOString() }],
  };

  sessions.set(id, session);
  return session;
}

function formatQuestion(question) {
  return {
    id: question.id,
    title: question.title,
    difficulty: question.difficulty,
    prompt: question.prompt,
    constraints: question.constraints,
    example: question.example,
  };
}

function resolveProviderConfig({ provider, model }) {
  const preferred = String(provider || "auto").trim().toLowerCase();
  const normalizedModel = String(model || "").trim();

  if (preferred === "fallback") {
    return { provider: "fallback", model: "fallback" };
  }
  if (preferred === "openai") {
    if (OPENAI_API_KEY) return { provider: "openai", model: normalizedModel || OPENAI_MODEL };
    return { provider: "fallback", model: "fallback" };
  }
  if (preferred === "ollama") {
    return { provider: "ollama", model: normalizedModel || OLLAMA_MODEL };
  }

  if (DEFAULT_LLM_PROVIDER === "openai" && OPENAI_API_KEY) {
    return { provider: "openai", model: OPENAI_MODEL };
  }
  if (DEFAULT_LLM_PROVIDER === "fallback") {
    return { provider: "fallback", model: "fallback" };
  }
  return { provider: "ollama", model: OLLAMA_MODEL };
}

function normalizePreferredLanguage(language) {
  const value = String(language || "").trim().toLowerCase();
  if (value === "c#" || value === "csharp") return "C#";
  return "Python";
}

function detectUnsupportedLanguageMention(text) {
  const msg = String(text || "").toLowerCase();
  const mentionsPython = /\bpython\b/.test(msg);
  const mentionsCSharp = /\bc#\b|\bcsharp\b|\bc sharp\b/.test(msg);
  if (mentionsPython || mentionsCSharp) return "";

  const unsupported = [
    "rust",
    "java",
    "javascript",
    "typescript",
    "go",
    "golang",
    "c++",
    "cpp",
    "kotlin",
    "swift",
    "ruby",
    "php",
  ];
  for (const lang of unsupported) {
    if (msg.includes(lang)) return lang;
  }
  return "";
}

function buildModelPrompt(session) {
  return [
    {
      role: "system",
      content:
        "You are a realistic coding interviewer. Be concise and practical. You must behave like a mock interview for DSA/LeetCode. " +
        "Do not reveal full solution immediately. Ask probing questions. If candidate is stuck, provide incremental hints. " +
        `Only support these programming languages: ${SUPPORTED_LANGUAGES.join(", ")}. ` +
        "If candidate asks for an unsupported language, refuse politely and ask them to choose from supported languages only. " +
        "When interview should end, produce final feedback and score. Return JSON only.",
    },
    {
      role: "user",
      content: JSON.stringify({
        instructions: {
          outputSchema: {
            reply: "string",
            completed: "boolean",
            feedback: {
              score: "number 1-10",
              strengths: ["string"],
              issues: ["string"],
              nextSteps: ["string"],
            },
          },
          rules: [
            "Keep interviewer response <= 120 words",
            "Start with question statement if this is first user turn",
            "Focus on approach, complexity, edge cases, and testing",
            "Constrain language support to Python or C# only",
            "Set completed=true when user asks to finish or after enough evaluation",
          ],
        },
        context: {
          turnCount: session.turnCount,
          maxTurns: MAX_TURNS,
          preferredLanguage: session.preferredLanguage,
          supportedLanguages: SUPPORTED_LANGUAGES,
          question: formatQuestion(session.question),
          lastCode: session.lastCode.slice(0, 6000),
          transcript: session.messages.slice(-12),
        },
      }),
    },
  ];
}

async function generateOpenAIInterviewerTurn(session) {
  try {
    const prompt = buildModelPrompt(session);
    const model = session.model || OPENAI_MODEL;
    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${OPENAI_API_KEY}`,
      },
      body: JSON.stringify({
        model,
        input: prompt,
        temperature: 0.4,
        max_output_tokens: 420,
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error("OpenAI API error:", errText);
      return providerErrorReply("openai", session.model, errText);
    }

    const data = await response.json();
    const text = extractOutputText(data);
    return coerceInterviewerReply(text, session);
  } catch (error) {
    console.error("OpenAI request failed:", error?.message || error);
    return providerErrorReply("openai", session.model, error?.message || String(error));
  }
}

async function generateOllamaInterviewerTurn(session) {
  try {
    const prompt = buildModelPrompt(session);
    const response = await fetch(`${OLLAMA_BASE_URL}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: session.model || OLLAMA_MODEL,
        messages: prompt,
        stream: false,
        options: {
          temperature: 0.4,
        },
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error("Ollama API error:", errText);
      return providerErrorReply("ollama", session.model, errText);
    }

    const data = await response.json();
    const text = data?.message?.content || "";
    return coerceInterviewerReply(text, session);
  } catch (error) {
    console.error("Ollama request failed:", error?.message || error);
    return providerErrorReply("ollama", session.model, error?.message || String(error));
  }
}

function coerceInterviewerReply(rawText, session) {
  const parsed = safeParseJson(rawText);
  if (parsed && typeof parsed.reply === "string" && parsed.reply.trim()) {
    const completed = Boolean(parsed.completed);
    const feedback = completed ? normalizeFeedback(parsed.feedback, session) : undefined;
    return { reply: parsed.reply.trim(), completed, feedback };
  }

  const extractedReply = tryExtractReplyFromJsonLike(rawText);
  if (extractedReply) {
    return { reply: extractedReply, completed: false };
  }

  const cleaned = stripCodeFences(String(rawText || "").trim());
  if (cleaned) {
    const completed = /\b(interview complete|session complete)\b/i.test(cleaned);
    const feedback = completed ? buildHeuristicFeedback(session) : undefined;
    return { reply: cleaned, completed, feedback };
  }

  return generateFallbackInterviewerTurn(session);
}

function stripCodeFences(text) {
  return text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
}

function tryExtractReplyFromJsonLike(text) {
  const source = String(text || "");
  const match = source.match(/"reply"\\s*:\\s*"([\\s\\S]*?)"\\s*(?:,|})/);
  if (!match) return "";
  const rawValue = match[1];
  try {
    return JSON.parse(`"${rawValue}"`).trim();
  } catch {
    return rawValue
      .replaceAll("\\n", "\n")
      .replaceAll('\\"', '"')
      .replaceAll("\\\\", "\\")
      .trim();
  }
}

function providerErrorReply(provider, model, reason) {
  const source = provider === "ollama" ? "Ollama" : "OpenAI";
  return {
    completed: false,
    reply:
      `${source} is selected but unavailable for model "${model || "default"}". ` +
      `Error: ${String(reason || "unknown error").slice(0, 220)} ` +
      `Fix the model/provider settings, then click New Interview.`,
  };
}

function generateFallbackInterviewerTurn(session) {
  const latestUser = session.messages[session.messages.length - 1]?.content?.toLowerCase() || "";
  const firstUserTurn = session.turnCount === 1;

  if (firstUserTurn) {
    const question = session.question;
    return {
      completed: false,
      reply:
        `Great. Let us begin.\n\nQuestion (${question.difficulty}): ${question.title}\n` +
        `${question.prompt}\n\nConstraints:\n- ${question.constraints.join("\n- ")}\n\n` +
        `Example:\nInput: ${question.example.input}\nOutput: ${question.example.output}\n\n` +
        "Walk me through your approach first before coding.",
    };
  }

  if (latestUser.includes("done") || latestUser.includes("finish") || session.turnCount >= 8) {
    return {
      completed: true,
      reply:
        "Interview complete. You demonstrated a workable approach. I scored based on problem understanding, complexity discussion, and communication. Review the feedback below and run another round with a new prompt.",
      feedback: buildHeuristicFeedback(session),
    };
  }

  const coaching = [
    "What is the time and space complexity of your current approach?",
    "How does your solution behave on edge cases like empty input or duplicates?",
    "Good direction. Can you explain why this data structure is the best fit here?",
    "Add one or two custom test cases and explain expected output.",
    "If this needed to scale to 10^5 elements, would your approach still pass?",
  ];

  const hint = session.question.hints[(session.turnCount - 2) % session.question.hints.length];
  const prompt = coaching[(session.turnCount - 2) % coaching.length];
  return {
    completed: false,
    reply: `${prompt}\n\nHint: ${hint}`,
  };
}

function normalizeFeedback(raw, session) {
  const fallback = buildHeuristicFeedback(session);
  if (!raw || typeof raw !== "object") return fallback;

  const scoreNum = Number(raw.score);
  const score = Number.isFinite(scoreNum) ? Math.max(1, Math.min(10, Math.round(scoreNum))) : fallback.score;

  const normalized = {
    score,
    strengths: normalizeArray(raw.strengths, fallback.strengths),
    issues: normalizeArray(raw.issues, fallback.issues),
    nextSteps: normalizeArray(raw.nextSteps, fallback.nextSteps),
    categoryScores: normalizeCategoryScores(raw.categoryScores, fallback.categoryScores),
    detailed: normalizeDetailed(raw.detailed, fallback.detailed),
  };
  return applyScorePolicy(normalized, session);
}

function normalizeArray(value, fallback) {
  if (!Array.isArray(value)) return fallback;
  const cleaned = value.map((x) => String(x).trim()).filter(Boolean).slice(0, 4);
  return cleaned.length ? cleaned : fallback;
}

function normalizeCategoryScores(value, fallback) {
  if (!value || typeof value !== "object") return fallback;
  const out = { ...fallback };
  for (const key of Object.keys(out)) {
    const num = Number(value[key]);
    if (Number.isFinite(num)) out[key] = clamp(num, 0, 10);
  }
  return out;
}

function normalizeDetailed(value, fallback) {
  if (!Array.isArray(value)) return fallback;
  const cleaned = value
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const category = String(item.category || "").trim();
      if (!category) return null;
      return {
        category,
        positives: normalizeArray(item.positives, []),
        improvements: normalizeArray(item.improvements, []),
      };
    })
    .filter(Boolean)
    .slice(0, 6);
  return cleaned.length ? cleaned : fallback;
}

function buildHeuristicFeedback(session) {
  const categoryScores = computeCategoryScores(session);
  const evalState = session.evaluation || createInitialEvaluation();
  const hasCode = evalState.codeSubmissions > 0;
  const complexityMentioned = categoryScores.complexityAnalysis >= 3;
  const edgeCasesMentioned = categoryScores.testingAndEdgeCases >= 3;

  let score = Math.round(
    Object.values(categoryScores).reduce((sum, n) => sum + n, 0) / Object.values(categoryScores).length,
  );
  if (complexityMentioned) score += 1;
  if (edgeCasesMentioned) score += 1;
  if (hasCode) score += 1;
  score = clamp(score, 0, 10);

  const detailed = buildDetailedFeedback(categoryScores);

  const feedback = {
    score,
    strengths: [
      hasCode ? "Submitted code for technical evaluation." : "Engaged with the interview prompt.",
      complexityMentioned ? "Discussed time/space complexity." : "Could deepen complexity analysis.",
    ],
    issues: [
      edgeCasesMentioned ? "Testing discussion can be more systematic." : "Edge-case coverage was limited.",
      hasCode ? "Could improve explanation precision under interview pressure." : "No meaningful code submission was provided.",
    ],
    nextSteps: [
      "Practice one medium-level problem daily with a 35-minute timer.",
      "After each solve, summarize complexity and 3 edge cases aloud.",
      "Repeat this mock interview with a different topic and language.",
    ],
    categoryScores,
    detailed,
  };
  return applyScorePolicy(feedback, session);
}

function createInitialEvaluation() {
  return {
    problemUnderstanding: 0,
    algorithmDesign: 0,
    complexityAnalysis: 0,
    codeQuality: 0,
    testingAndEdgeCases: 0,
    communication: 0,
    turnsAnalyzed: 0,
    substantiveTurns: 0,
    codeSubmissions: 0,
    totalCodeChars: 0,
  };
}

function updateEvaluationFromTurn(session, { userMessage, code }) {
  const e = session.evaluation || createInitialEvaluation();
  const msg = String(userMessage || "").toLowerCase();
  const codeText = String(code || "");
  const substantiveMessage = isSubstantiveMessage(msg);
  const meaningfulCode = isMeaningfulCode(codeText);

  if (substantiveMessage) e.substantiveTurns += 1;

  if (/\b(approach|idea|plan|strategy|intuition|because)\b/.test(msg)) e.problemUnderstanding += 0.5;
  if (/\b(hash|map|stack|queue|heap|dp|dynamic|pointer|binary search|graph|tree)\b/.test(msg)) e.algorithmDesign += 0.6;
  if (/\bo\(|complexity|time|space\b/.test(msg)) e.complexityAnalysis += 0.8;
  if (/\b(edge|empty|null|duplicate|test|case|boundary)\b/.test(msg)) e.testingAndEdgeCases += 0.7;
  if (msg.length > 80) e.communication += 0.4;
  if (substantiveMessage && msg.length >= 20) e.communication += 0.3;

  if (meaningfulCode) {
    e.codeSubmissions += 1;
    e.totalCodeChars += codeText.trim().length;
    e.codeQuality += 1.2;
    if (/\bfor\b|\bwhile\b/.test(codeText)) e.algorithmDesign += 0.2;
    if (/\bif\b|\breturn\b/.test(codeText)) e.problemUnderstanding += 0.2;
    if (/\b(dictionary|hashmap|stack|list|array|set)\b/i.test(codeText)) e.algorithmDesign += 0.4;
    if (/\bif\b.*\breturn\b/s.test(codeText)) e.testingAndEdgeCases += 0.3;
  }

  e.turnsAnalyzed += 1;
  for (const key of Object.keys(e)) {
    if (["turnsAnalyzed", "substantiveTurns", "codeSubmissions", "totalCodeChars"].includes(key)) continue;
    e[key] = clamp(e[key], 0, 10);
  }
  session.evaluation = e;
}

function computeCategoryScores(session) {
  const e = session.evaluation || createInitialEvaluation();
  const participationFactor = e.turnsAnalyzed > 0 ? clamp(e.substantiveTurns / e.turnsAnalyzed, 0, 1) : 0;
  return {
    problemUnderstanding: clamp(e.problemUnderstanding * participationFactor, 0, 10),
    algorithmDesign: clamp(e.algorithmDesign * participationFactor, 0, 10),
    complexityAnalysis: clamp(e.complexityAnalysis * participationFactor, 0, 10),
    codeQuality: clamp(e.codeQuality, 0, 10),
    testingAndEdgeCases: clamp(e.testingAndEdgeCases * participationFactor, 0, 10),
    communication: clamp(e.communication * participationFactor, 0, 10),
  };
}

function buildDetailedFeedback(categoryScores) {
  return [
    {
      category: "Testing & Validation",
      positives: categoryScores.testingAndEdgeCases >= 7
        ? ["You reasoned about edge cases with practical checks."]
        : ["You identified some edge conditions during discussion."],
      improvements: categoryScores.testingAndEdgeCases >= 7
        ? ["Add an explicit automated/unit testing strategy under time pressure."]
        : ["State specific test cases and expected outputs before finalizing."],
    },
    {
      category: "Scalability & Implementation Quality",
      positives: categoryScores.algorithmDesign >= 7
        ? ["Your data structure choices were aligned with constraints."]
        : ["You converged on a workable implementation path."],
      improvements: categoryScores.complexityAnalysis >= 7
        ? ["Discuss trade-offs for larger-scale scenarios more explicitly."]
        : ["Quantify time/space complexity and trade-offs clearly."],
    },
  ];
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, Number(value)));
}

function isSubstantiveMessage(message) {
  const msg = String(message || "").trim();
  if (msg.length < 12) return false;
  if (/^(hi|hello|hey|ok|done|thanks)$/i.test(msg)) return false;
  return true;
}

function isMeaningfulCode(codeText) {
  const code = String(codeText || "").trim();
  if (!code) return false;
  const normalized = code.replace(/\s+/g, " ").toLowerCase();
  const placeholders = [
    "def solve(): pass",
    "def solve():",
    "public void solve() { // todo }",
    "// todo",
    "pass",
  ];
  if (placeholders.some((p) => normalized === p)) return false;
  if (/^\s*using system;\s*public class solution\s*\{\s*public void solve\(\)\s*\{\s*\/\/ todo\s*\}\s*\}\s*$/i.test(code)) return false;
  if (/^\s*def solve\(\):\s*pass\s*$/i.test(code)) return false;
  return code.length >= 20;
}

function applyScorePolicy(feedback, session) {
  const out = { ...feedback };
  const evalState = session.evaluation || createInitialEvaluation();
  const noCode = evalState.codeSubmissions === 0;

  if (noCode) {
    out.score = 0;
    out.categoryScores = {
      problemUnderstanding: 0,
      algorithmDesign: 0,
      complexityAnalysis: 0,
      codeQuality: 0,
      testingAndEdgeCases: 0,
      communication: 0,
    };
    out.detailed = [
      {
        category: "Testing & Validation",
        positives: [],
        improvements: ["No code was submitted, so testing strategy could not be evaluated."],
      },
      {
        category: "Scalability & Implementation Quality",
        positives: [],
        improvements: ["No implementation was submitted, so quality and scalability were not assessable."],
      },
    ];
    out.issues = [
      "No meaningful code was submitted.",
      "No algorithm implementation was available to evaluate.",
    ];
    out.strengths = ["Session started, but no technical solution was submitted."];
    out.nextSteps = [
      "Submit a full Python or C# solution in the next attempt.",
      "Explain complexity and at least 2 edge cases after coding.",
      "Use the Send Code button after each meaningful revision.",
    ];
  }

  return out;
}

function extractOutputText(responseJson) {
  if (!responseJson) return "";
  if (typeof responseJson.output_text === "string") return responseJson.output_text;
  if (!Array.isArray(responseJson.output)) return "";
  const chunks = [];
  for (const item of responseJson.output) {
    if (!Array.isArray(item.content)) continue;
    for (const block of item.content) {
      if (typeof block.text === "string") chunks.push(block.text);
    }
  }
  return chunks.join("\n");
}

function safeParseJson(text) {
  if (!text) return null;
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function serveStatic(req, res) {
  const reqPath = req.url === "/" ? "/index.html" : req.url;
  const safePath = path.normalize(reqPath).replace(/^\/+/, "");
  const filePath = path.join(publicDir, safePath);

  if (!filePath.startsWith(publicDir)) {
    return sendJson(res, 403, { error: "Forbidden" });
  }

  try {
    const data = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { "Content-Type": mimeTypes[ext] || "application/octet-stream" });
    res.end(data);
  } catch {
    sendJson(res, 404, { error: "File not found" });
  }
}

function sendJson(res, code, payload) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString("utf-8").trim();
  if (!body) return {};
  return JSON.parse(body);
}

function loadDotEnv(envPath) {
  try {
    const content = fsSync.readFileSync(envPath, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const idx = trimmed.indexOf("=");
      if (idx <= 0) continue;
      const key = trimmed.slice(0, idx).trim();
      const value = trimmed.slice(idx + 1).trim();
      if (!(key in process.env)) process.env[key] = value;
    }
  } catch {
    // .env is optional.
  }
}

function isSessionExpired(session) {
  return Date.now() >= new Date(session.expiresAt).getTime();
}

function finalizeTimedOutSession(session) {
  session.finished = true;
  session.feedback = session.feedback || buildHeuristicFeedback(session);
  return {
    reply: "Time is up. Interview complete.",
    completed: true,
    feedback: session.feedback,
    turnCount: session.turnCount,
  };
}

function finalizeEndedSession(session) {
  session.finished = true;
  session.feedback = session.feedback || buildHeuristicFeedback(session);
  return {
    reply: "Interview ended. Your score and post-interview analysis are ready.",
    completed: true,
    feedback: session.feedback,
    turnCount: session.turnCount,
  };
}

async function listOllamaModels() {
  try {
    const response = await fetch(`${OLLAMA_BASE_URL}/api/tags`);
    if (!response.ok) return [];
    const data = await response.json();
    if (!Array.isArray(data?.models)) return [];
    return data.models
      .map((m) => String(m.name || "").trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}
