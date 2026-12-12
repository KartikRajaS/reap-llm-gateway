# Stop Juggling Free LLM API Keys: One Endpoint for Every Coding Agent

### How to pool free AI tokens from Gemini, Groq, NVIDIA, OpenRouter and your own laptop behind a single self-hosted gateway

Your coding agent is halfway through a refactor. It has read the files, made a plan and edited three of them. Then:

```
429 Too Many Requests
```

You have hit the free-tier limit. So you find another provider, create another key, change the base URL, pick a different model name and start again. An hour later, that one runs out too.

The annoying part is that you probably weren't out of free tokens. You were out of free tokens *at one provider*, while the others sat idle.

That's why I built **REAP LLM Gateway**. It runs on your machine, holds your free-tier keys, and gives every tool you use one URL and one model name: `auto`.

In this guide, you'll set it up, connect your coding agents, and learn how many free tokens you can really expect.

![REAP LLM Gateway dashboard showing capacity, usage and reliability](medium-images/1-dashboard.png)

---

## How many free tokens are we talking about?

You've seen the headlines promising billions. Here is where that kind of number comes from.

REAP's catalog lists Gemini 3.1 Flash Lite and Gemini 3.5 Flash Lite at 500 free requests per day each, with a limit of 250,000 tokens per minute. Send the largest possible prompt every time, and the math looks like this:

```
2 models × 500 requests × 250,000 tokens = 250 million tokens/day
250 million × 30 days                    = 7.5 billion tokens/month
```

It's a real ceiling, but you won't get near it. Nobody sends a 250,000-token prompt a thousand times a day. At a more ordinary 10,000 tokens per request, the same two models give you:

```
1,000 requests × 10,000 tokens × 30 days = 300 million tokens/month
```

That is still a lot of free AI from one provider. But notice what runs out first: **requests, not tokens**. Coding agents make many small calls, so adding providers helps more than chasing a bigger token number.

Limits change often, so check each provider's page before relying on these.

---

## Does it actually work?

I tested every model REAP could reach with my own free keys on December 11, 2026. **45 of 46 models answered**, across six providers:

- **Google AI Studio:** 13 models
- **NVIDIA NIM:** 12 models
- **OpenRouter:** 9 of 10 models (one was rate-limited upstream)
- **BazaarLink:** 6 models
- **Groq:** 4 models
- **Z.AI:** 1 model

Then I sent 18 requests to `auto`. All 18 succeeded, and four of them recovered from a slow or failing model along the way. My client never noticed.

The test also showed how quickly "free" changes. SambaNova and Mistral now ask for payment before they answer, and several Gemini models appear in Google's list with a free quota of zero. I removed them all from REAP's catalog.

---

## What REAP does

REAP stands for **Routing, Enforcement, Analytics & Proxy**. It sits between your tools and your providers:

```
Claude Code ─┐                      ┌─ Gemini
Codex CLI   ─┤                      ├─ Groq
Cursor      ─┼──►  REAP (auto)  ──►─┼─ NVIDIA NIM
OpenCode    ─┤                      ├─ OpenRouter
Your app    ─┘                      └─ Ollama (local)
```

For every request, it:

- **Picks a model.** It looks at prompt length, code, stack traces, images and tool calls, then matches the request to a suitable model.
- **Switches when one fails.** If a provider is rate-limited or down, it tries the next one, up to 12 attempts by default.
- **Handles slow starts.** If the first token takes too long, it can start a backup request.
- **Blocks paid models.** The free-only guard is on by default.

It speaks the OpenAI Chat Completions, OpenAI Responses and Anthropic Messages formats, so most tools need only a new URL.

---

## Step 1: Start the gateway

You need Git and Docker.

```bash
git clone https://github.com/KartikRajaS/reap-llm-gateway.git
cd reap-llm-gateway
cp .env.example .env
```

Generate two secrets by running this command twice:

```bash
openssl rand -hex 32
```

Open `.env` and paste them in:

```bash
ENCRYPTION_KEY=<first value>
GATEWAY_API_KEYS=<second value>
```

The first encrypts your provider keys. The second is the password your tools will use to reach REAP. Keep both safe, and don't commit `.env`.

Now start it:

```bash
docker compose up --build -d
```

You now have the console at `http://localhost:3000` and the API at `http://localhost:4000`. Both are reachable only from your own machine by default.

---

## Step 2: Add your free keys

Open the console, click **Token**, and enter your `GATEWAY_API_KEYS` value. Then go to **Settings → Providers & Keys**.

You don't need every provider. Start with these three:

1. **Google AI Studio.** Large context and image support. Free-tier prompts may be used for training.
2. **Groq.** Very fast. The free token limits are small, so it suits short requests.
3. **NVIDIA NIM.** Coding and reasoning models at 40 requests per minute.

Want more headroom? Add **OpenRouter**, **Z.AI** or **BazaarLink**. REAP's catalog covers 16 providers, including local ones.

![Adding a provider API key in REAP's settings](medium-images/2-settings.png)

REAP validates each key when you save it and stores it encrypted.

> **Play fair.** Don't create multiple accounts to get around a provider's limits. It can break their terms and get you banned. Pooling *different* providers is the point.

---

## Step 3: Test it

```bash
export REAP_API_KEY="<your GATEWAY_API_KEYS value>"

curl -i http://localhost:4000/v1/chat/completions \
  -H "Authorization: Bearer $REAP_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "auto",
    "messages": [{"role": "user", "content": "Write a TypeScript debounce helper"}]
  }'
```

Look at the response headers. `X-REAP-Provider` and `X-REAP-Model` tell you who answered, and `X-REAP-Hops` tells you about the attempts it took to get there.

---

## Step 4: Connect your coding agent

### Claude Code

```bash
export ANTHROPIC_BASE_URL="http://localhost:4000"
export ANTHROPIC_AUTH_TOKEN="$REAP_API_KEY"
export ANTHROPIC_MODEL="auto"
export ANTHROPIC_DEFAULT_OPUS_MODEL="auto"
export ANTHROPIC_DEFAULT_SONNET_MODEL="auto"
export ANTHROPIC_DEFAULT_HAIKU_MODEL="auto"

claude
```

To be clear, this does not give you free Claude. You get the Claude Code interface with free models answering behind it.

### Codex CLI

Add this to `~/.codex/config.toml`:

```toml
model = "auto"
model_provider = "reap"

[model_providers.reap]
name = "REAP Free Gateway"
base_url = "http://localhost:4000/v1"
wire_api = "responses"
env_key = "REAP_API_KEY"
```

### Aider

```bash
export OPENAI_API_BASE="http://localhost:4000/v1"
export OPENAI_API_KEY="$REAP_API_KEY"

aider --model openai/auto
```

### Almost everything else

Cline, Continue, OpenCode and other OpenAI-compatible tools need the same three values:

- **Base URL:** `http://localhost:4000/v1`
- **API key:** your gateway token
- **Model:** `auto`

You'll find copy-ready snippets in the console under **Settings → Coding Agent Setup Guide**.

---

## Not a developer? Use the Chat screen

Once REAP is running, you don't need a coding agent. Open **Chat** in the console and start typing.

![Chatting with free models in REAP's Chat screen](medium-images/3-chat.png)

You can attach photos, PDFs, CSVs and text files. With automatic routing, a message with a photo goes only to a model that can see images. Conversations are saved in your browser, and the model picker flags models that may train on what you send.

---

## Add a safety net that never runs out

Free quotas end. Your laptop doesn't. If you use [Ollama](https://ollama.com), pull a model:

```bash
ollama pull qwen2.5-coder:7b
```

Then turn it on in `.env`:

```bash
OLLAMA_ENABLED=true
```

Run `docker compose up -d` again, and REAP can use your local model too. It won't match the best cloud models, but it has no daily quota. LM Studio and llama.cpp work the same way.

---

## Before you paste in your company's code

Free often means you pay with data. Some providers may train on free-tier prompts.

For sensitive work, add this header:

```
X-REAP-Privacy: true
```

REAP will then route only to providers its catalog marks as not training on prompts, or to local models. Treat that as a filter rather than a legal guarantee, and read the provider's policy yourself. For anything truly confidential, stay local.

---

## What it won't do

- **It won't match a top paid model.** Free models are good for tests, boilerplate, explanations and small fixes. Hard architectural work is another matter.
- **It won't behave identically every time.** Different models may answer different requests.
- **It won't remove limits.** If every provider is exhausted, you wait or go local.
- **It isn't a production backend.** Free tiers come with no promises.

---

## Final thoughts

You don't need one provider with an enormous free plan. You need several modest ones and something to switch between them, so that a rate limit becomes a routing decision instead of the end of your session.

Start with one key and one agent. Add a second provider the first time you hit a limit.

**The code is on GitHub: [KartikRajaS/reap-llm-gateway](https://github.com/KartikRajaS/reap-llm-gateway).** If it saves you a few 429s, a star helps others find it.

Which free provider has lasted longest for you? Tell me in the comments, and I'll look at adding the ones I've missed.
</content>
</invoke>
<invoke name="Bash">
<parameter name="command">cd "/Users/kartikrajas/SKRANX Projects/skranx-free-llm"; wc -w docs/medium-blog-post.md; git fetch -q origin 2>/dev/null; git branch -r; git show origin/main:docker-compose.yml | grep -nE "GATEWAY_API_KEYS|ports|4000:|3000:"; git ls-tree -r origin/main --name-only | grep -E "ChatPage|env.example"; grep -rn "X-REAP-Hops" backend/src --include=*.ts | head -4; grep -n "Token" frontend/src/App.tsx | head