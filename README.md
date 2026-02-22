# AI Interview Prep Tool

A local mock interview web app for LeetCode-style data structures and algorithms practice.

## Features
- Chat-based AI interviewer flow
- Token-by-token streaming for live interview responses (Ollama)
- Split-screen layout (interview + code editor)
- Random coding question with constraints and examples
- Iterative hints and follow-up probing
- End-of-interview score + strengths/issues/next steps
- Provider selection: Ollama (local), OpenAI, or fallback mode

## Run
1. Copy `.env.example` to `.env`
2. Start Ollama and pull a model (recommended):

```bash
ollama pull qwen2.5-coder:7b
```

3. Optional: set `OPENAI_API_KEY` in `.env` if you also want OpenAI available
4. Start:

```bash
npm run dev
```

Open `http://localhost:3000`.

## Notes
- Default provider is `ollama` and default model is `qwen2.5-coder:7b`.
- You can change provider and model in the top bar before starting a new interview.
- The app now shows provider/model errors directly instead of silently falling back.
