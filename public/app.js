const state = {
  sessionId: null,
  completed: false,
  expiresAt: null,
  timerIntervalId: null,
  timerExpiredAnnounced: false,
  isSending: false,
  isTimingOut: false,
  ollamaModels: [],
};

const el = {
  messages: document.getElementById("messages"),
  questionCard: document.getElementById("questionCard"),
  feedback: document.getElementById("feedback"),
  chatForm: document.getElementById("chatForm"),
  messageInput: document.getElementById("messageInput"),
  sendBtn: document.getElementById("sendBtn"),
  codeInput: document.getElementById("codeInput"),
  languageSelect: document.getElementById("languageSelect"),
  newInterviewBtn: document.getElementById("newInterviewBtn"),
  endInterviewBtn: document.getElementById("endInterviewBtn"),
  timerBadge: document.getElementById("timerBadge"),
  providerSelect: document.getElementById("providerSelect"),
  modelSelect: document.getElementById("modelSelect"),
  sendCodeBtn: document.getElementById("sendCodeBtn"),
  codeStatus: document.getElementById("codeStatus"),
  editorPane: document.getElementById("editorPane"),
  toggleEditorBtn: document.getElementById("toggleEditorBtn"),
  floatingEditorToggle: document.getElementById("floatingEditorToggle"),
};

boot();

async function boot() {
  attachHandlers();
  await hydrateOllamaModels();
  refreshModelOptions();
  await startSession();
}

function attachHandlers() {
  el.chatForm.addEventListener("submit", onSubmitMessage);
  el.newInterviewBtn.addEventListener("click", startSession);
  el.endInterviewBtn.addEventListener("click", onEndInterview);
  el.toggleEditorBtn.addEventListener("click", toggleEditor);
  el.floatingEditorToggle.addEventListener("click", toggleEditor);
  el.providerSelect.addEventListener("change", onProviderChange);
  el.sendCodeBtn.addEventListener("click", onSendCode);
  el.codeInput.addEventListener("keydown", onCodeKeyDown);
}

function onProviderChange() {
  refreshModelOptions();
}

function refreshModelOptions() {
  const provider = el.providerSelect.value;
  const current = el.modelSelect.value;
  let options = [];

  if (provider === "ollama") {
    options = state.ollamaModels.length ? state.ollamaModels : ["qwen2.5-coder:7b", "qwen2.5-coder:14b", "llama3.1:latest"];
  } else if (provider === "openai") {
    options = ["gpt-4o-mini"];
  } else {
    options = ["fallback"];
  }

  el.modelSelect.innerHTML = options.map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join("");
  if (options.includes(current)) {
    el.modelSelect.value = current;
  }
}

function toggleEditor() {
  const isClosed = el.editorPane.classList.toggle("closed");
  el.toggleEditorBtn.textContent = isClosed ? "Show" : "Hide";
}

async function startSession() {
  resetView();
  const preferredLanguage = el.languageSelect.value;
  const provider = el.providerSelect.value;
  const model = el.modelSelect.value;

  const res = await fetch("/api/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ preferredLanguage, provider, model }),
  });

  const data = await res.json();
  state.sessionId = data.sessionId;
  state.completed = false;
  state.expiresAt = data.expiresAt || null;
  state.timerExpiredAnnounced = false;
  state.isTimingOut = false;
  el.codeStatus.textContent = "Not sent";
  el.codeInput.value = defaultCodeForLanguage(el.languageSelect.value);
  startTimer(state.expiresAt);

  addMessage("assistant", data.greeting.content);
}

async function onEndInterview() {
  if (!state.sessionId || state.completed || state.isSending || state.isTimingOut) return;
  const confirmed = window.confirm("End interview now? You will receive your score and post-interview analysis.");
  if (!confirmed) return;

  setSending(true);
  try {
    const res = await fetch("/api/session/end", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: state.sessionId }),
    });
    const data = await safeReadJson(res);
    if (!res.ok || !data) {
      throw new Error(data?.error || "Failed to end interview.");
    }

    state.completed = true;
    addMessage("assistant", data.reply || "Interview ended.");
    renderFeedback(data.feedback);
    el.messageInput.placeholder = "Interview complete. Start a new interview to continue.";
  } catch (error) {
    addMessage("assistant", `Unable to end interview: ${error.message}`);
  } finally {
    setSending(false);
  }
}

async function onSubmitMessage(event) {
  event.preventDefault();
  if (state.completed || state.isSending) return;

  const message = el.messageInput.value.trim();
  if (!message) return;

  el.messageInput.value = "";
  await runInterviewTurn({
    userBubbleText: message,
    message,
    code: "",
  });
}

async function runInterviewTurn({ userBubbleText, message, code }) {
  addMessage("user", userBubbleText);
  setSending(true);
  const assistantNode = addMessage("assistant", "");
  const stopThinking = startThinkingIndicator(assistantNode);
  try {
    const res = await fetch("/api/interview/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: state.sessionId,
        message,
        code,
        language: el.languageSelect.value,
      }),
    });

    if (!res.ok || !res.body) {
      const err = await safeReadJson(res);
      throw new Error(err?.error || "Streaming failed.");
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finalPayload = null;
    let streamedRaw = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const frames = buffer.split("\n\n");
      buffer = frames.pop() || "";
      for (const frame of frames) {
        if (!frame.startsWith("data: ")) continue;
        const payload = JSON.parse(frame.slice(6));
        if (payload.type === "token") {
          streamedRaw += payload.token;
        }
        if (payload.type === "done") finalPayload = payload;
      }
    }

    if (finalPayload) {
      stopThinking();
      const finalText = String(finalPayload.reply || streamedRaw || "").trim();
      await typewriter(assistantNode, finalText);
      if (finalPayload.completed) {
        state.completed = true;
        renderFeedback(finalPayload.feedback);
        el.messageInput.placeholder = "Interview complete. Start a new interview to continue.";
      }
      return { ok: true, completed: Boolean(finalPayload.completed) };
    }
    return { ok: true, completed: false };
  } catch (error) {
    stopThinking();
    assistantNode.textContent = `There was an issue contacting the interview engine: ${error.message}`;
    return { ok: false, completed: false };
  } finally {
    stopThinking();
    setSending(false);
  }
}

async function onSendCode() {
  if (state.completed || state.isSending) return;
  const code = el.codeInput.value.trim();
  if (!code) return;

  el.codeStatus.textContent = "Sending...";
  const result = await runInterviewTurn({
    userBubbleText: "Code sent.",
    message: "I submitted my current code. Review it and continue the interview based on this solution.",
    code: el.codeInput.value,
  });
  el.codeStatus.textContent = result.ok
    ? `Code sent at ${new Date().toLocaleTimeString()}`
    : "Send failed";
}

function onCodeKeyDown(event) {
  if (event.key !== "Tab") return;
  event.preventDefault();
  const { selectionStart, selectionEnd, value } = el.codeInput;
  const tab = "  ";
  el.codeInput.value = value.slice(0, selectionStart) + tab + value.slice(selectionEnd);
  const caret = selectionStart + tab.length;
  el.codeInput.setSelectionRange(caret, caret);
}

function renderFeedback(feedback) {
  if (!feedback) return;
  const detailed = Array.isArray(feedback.detailed) ? feedback.detailed : [];
  const categoryScores = feedback.categoryScores || {};
  const skillsRows = Object.entries(categoryScores);
  const rating = feedback.score >= 9 ? "Excellent" : feedback.score >= 7 ? "Good" : feedback.score >= 5 ? "Fair" : "Needs Work";

  el.feedback.classList.remove("hidden");
  el.feedback.innerHTML = `
    <div class="feedback-head">
      <div>
        <h3>Interview Complete</h3>
        <p class="feedback-sub">Your performance feedback is ready</p>
      </div>
      <div class="score-wrap">
        <span class="score-pill">${escapeHtml(rating)}</span>
        <div class="score">${escapeHtml(String(feedback.score))}/10</div>
      </div>
    </div>
    <div class="tabs">
      <button class="tab active" data-tab="overview">Overview</button>
      <button class="tab" data-tab="detailed">Detailed Feedback</button>
      <button class="tab" data-tab="skills">Skills Analysis</button>
    </div>
    <div class="panel active" data-panel="overview">
      <div class="issue-box">
        <h4>Key Issues Identified</h4>
        <ul class="issues">${feedback.issues.map((i) => `<li>${escapeHtml(i)}</li>`).join("")}</ul>
      </div>
      <h4>Strengths</h4>
      <ul>${feedback.strengths.map((s) => `<li>${escapeHtml(s)}</li>`).join("")}</ul>
      <h4>Next Steps</h4>
      <ul>${feedback.nextSteps.map((n) => `<li>${escapeHtml(n)}</li>`).join("")}</ul>
    </div>
    <div class="panel" data-panel="detailed">
      ${detailed.map((item) => `
        <div class="detail-item">
          <div class="detail-head">${escapeHtml(item.category || "")}</div>
          <div class="detail-cols">
            <div>
              <h5 class="good">Positives</h5>
              <ul>${(item.positives || []).map((p) => `<li>${escapeHtml(p)}</li>`).join("")}</ul>
            </div>
            <div>
              <h5 class="bad">Areas To Improve</h5>
              <ul>${(item.improvements || []).map((p) => `<li>${escapeHtml(p)}</li>`).join("")}</ul>
            </div>
          </div>
        </div>
      `).join("")}
    </div>
    <div class="panel" data-panel="skills">
      <h4>Skills Performance Comparison</h4>
      <div class="skills-grid">
        ${skillsRows.map(([k, v]) => `
          <div class="skill-row">
            <div class="skill-label">${escapeHtml(formatSkillName(k))}</div>
            <div class="bar-track"><div class="bar-user" style="width:${Math.max(0, Math.min(100, Number(v) * 10))}%"></div></div>
            <div class="skill-score">${escapeHtml(String(v))}/10</div>
          </div>
        `).join("")}
      </div>
    </div>
  `;

  const tabs = el.feedback.querySelectorAll(".tab");
  const panels = el.feedback.querySelectorAll(".panel");
  for (const tab of tabs) {
    tab.addEventListener("click", () => {
      const target = tab.dataset.tab;
      for (const t of tabs) t.classList.toggle("active", t === tab);
      for (const p of panels) p.classList.toggle("active", p.dataset.panel === target);
    });
  }
}

function addMessage(role, text) {
  const node = document.createElement("div");
  node.className = `msg ${role}`;
  node.textContent = text;
  el.messages.appendChild(node);
  el.messages.scrollTop = el.messages.scrollHeight;
  return node;
}

function setSending(isSending) {
  state.isSending = isSending;
  el.sendBtn.disabled = isSending || state.completed;
  el.sendBtn.textContent = "Send";
  el.sendCodeBtn.disabled = isSending || state.completed;
  el.sendCodeBtn.textContent = "Send Code";
  el.endInterviewBtn.disabled = isSending || state.completed;
}

function resetView() {
  if (state.timerIntervalId) {
    clearInterval(state.timerIntervalId);
    state.timerIntervalId = null;
  }
  el.messages.innerHTML = "";
  el.questionCard.classList.add("hidden");
  el.questionCard.innerHTML = "";
  el.feedback.classList.add("hidden");
  el.feedback.innerHTML = "";
  el.messageInput.placeholder = "Share your approach, ask for a hint, or type done to finish.";
  el.timerBadge.textContent = "10:00";
  el.codeInput.value = defaultCodeForLanguage(el.languageSelect.value);
}

async function hydrateOllamaModels() {
  try {
    const res = await fetch("/api/models");
    if (!res.ok) return;
    const data = await res.json();
    if (!Array.isArray(data.models) || data.models.length === 0) return;
    state.ollamaModels = data.models;
  } catch {
    state.ollamaModels = [];
  }
}

async function safeReadJson(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

async function typewriter(node, text) {
  node.textContent = "";
  const content = String(text || "");
  for (let i = 0; i < content.length; i += 1) {
    node.textContent += content[i];
    if (i % 3 === 0) {
      el.messages.scrollTop = el.messages.scrollHeight;
      await sleep(5);
    }
  }
  el.messages.scrollTop = el.messages.scrollHeight;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function startTimer(expiresAt) {
  if (state.timerIntervalId) clearInterval(state.timerIntervalId);
  if (!expiresAt) return;
  const expiryTs = new Date(expiresAt).getTime();
  if (!Number.isFinite(expiryTs)) return;

  const tick = () => {
    const remaining = Math.max(0, expiryTs - Date.now());
    const totalSec = Math.ceil(remaining / 1000);
    const mm = String(Math.floor(totalSec / 60)).padStart(2, "0");
    const ss = String(totalSec % 60).padStart(2, "0");
    el.timerBadge.textContent = `${mm}:${ss}`;

    if (remaining <= 0) {
      clearInterval(state.timerIntervalId);
      state.timerIntervalId = null;
      if (!state.completed && !state.timerExpiredAnnounced) {
        state.timerExpiredAnnounced = true;
        handleTimerExpiry();
      }
    }
  };

  tick();
  state.timerIntervalId = setInterval(tick, 1000);
}

async function handleTimerExpiry() {
  if (state.isTimingOut || state.completed || !state.sessionId) return;
  state.isTimingOut = true;
  setSending(true);
  try {
    const res = await fetch("/api/session/timeout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: state.sessionId }),
    });
    const data = await safeReadJson(res);
    if (!res.ok || !data) {
      throw new Error(data?.error || "Failed to finalize timed interview.");
    }
    state.completed = true;
    addMessage("assistant", data.reply || "Time is up. Interview complete.");
    renderFeedback(data.feedback);
    el.messageInput.placeholder = "Time is up. Start a new interview.";
  } catch (error) {
    state.completed = true;
    addMessage("assistant", `Time is up. ${error.message}`);
    el.messageInput.placeholder = "Time is up. Start a new interview.";
  } finally {
    state.isTimingOut = false;
    setSending(false);
  }
}

function defaultCodeForLanguage(language) {
  const map = {
    Python: "def solve():\n    pass",
    "C#": "using System;\n\npublic class Solution\n{\n    public void Solve()\n    {\n        // TODO\n    }\n}",
  };
  return map[language] || "def solve():\n    pass";
}

function startThinkingIndicator(node) {
  let frame = 0;
  const frames = ["Thinking.", "Thinking..", "Thinking..."];
  node.textContent = frames[0];
  const id = setInterval(() => {
    frame = (frame + 1) % frames.length;
    node.textContent = frames[frame];
  }, 260);
  return () => clearInterval(id);
}

function formatSkillName(value) {
  return String(value)
    .replace(/([A-Z])/g, " $1")
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^./, (c) => c.toUpperCase());
}
