# Recon brief — Fireworks Ultra-fast Buildathon (Indie track)

_Written 2026-12-17. Deadline **Mon 2026-12-21 07:59 UTC** (Sun 11:59 PM PST)._

## Decision-changing facts (CONFIRMED unless marked)

- **Indie judging:** originality, ambition, working end to end, **plus quality of Nexus use**. Verified Nexus use is required for prize eligibility. Exact weights are still "pending".
- **Indie prizes (each model stream):** $11K / $4K / $3K. The open-only and open+closed streams pay the same. There is also a $10K pool of "additional prizes" that isn't specified.
- **Submission:** public GitHub repo, overview, demo video on HackerSquad, **human narration (AI voiceover means disqualification)**, and a private Nexus dashboard screenshot from each builder (Analytics + Savings).
- **New work only**, built from Dec 14 onward. Token spend earns no points.
- **Booster challenges:** a LinkedIn/X post earns "Ultra-fast Booster" access on open models. One challenge a day at 17:00 UTC through Dec 19. Today (Dec 17) is a rest day but still has a booster at 17:00 UTC.

## Technology cards

### 1. Fireworks Nexus (the CLI and the dev workflow)
- **What it is:** a CLI plus a dashboard. It points an existing coding agent (Claude Code, Codex, Cursor, OpenCode…) at Fireworks, which picks a model on each turn.
- **Why it exists:** coding-agent spend is dominated by frontier models doing routine work.
- **What it replaces:** paying Opus/GPT prices for every turn, or switching models by hand. Now cheap turns go to open models on their own and hard turns go to closed ones.
- **What you can do:** `nexus claude` / `codex` / `opencode`; `nexus auto --providers fireworks` (open-only); `nexus claude usage --json`; `nexus status --json`; dashboard at nexus.fireworks.ai/routing.
- **What it can't do:** no per-request routing control. Pinning an open model on Pro/Team returns **HTTP 403**. Region is US only. There's no usage API (only local JSON plus the dashboard).
- **Cost:** `curl -fsSL https://nexus.fireworks.ai/install.sh | bash`, then a browser `nexus login`. Needs Node 22+ (this machine has v22.22.1 ✓).

### 2. Nexus Auto as an app runtime (the less obvious half)
- **What it is:** the same router behind a **public HTTP endpoint**, so an *application* can call `model="auto"`, not just a coding agent.
- **Endpoints:** OpenAI Chat/Responses at `https://api.fireworks.ai/inference/v1`, Anthropic Messages at `https://api.fireworks.ai/inference`. Auth is a `fw_…` key. Closed models are enabled with the `x-anthropic-api-key` / `x-openai-api-key` headers.
- **What it replaces:** hand-written "if easy, use the cheap model" routing logic inside apps.
- **Observability:** the response `model` field names the model that served the turn (e.g. `glm-5p3`, `claude-opus-5-5`). That's enough to *show* routing decisions live in a UI.
- **What it can't do:** it decides once per user turn, using signals that aren't published. You can't steer it per request except by choosing which providers' keys are present.

### 3. Ultra-fast open-model inference
- **Claim (slides only, NOT docs):** 900–1,200 tok/s steady, 2,000+ peak, "up to 8× faster". Live on DeepSeek V4.1 Flash and needs the Booster.
- **Why it matters:** at around 1,000 tok/s, generation is faster than a person can read. Apps can regenerate whole artifacts on every keystroke, or run tens of agent iterations in the time one frontier call takes.
- **Open models listed:** kimi-k3(-fast), glm-5p3(-fast/-flash), deepseek-v4p1-flash (list dated Sept 27, possibly stale).

**Skipped:** fine-tuning, Nexus Desktop, enterprise controls, and the LiteLLM/Portkey gateways. None of them carry weight for a 60-hour Indie entry.

## Saturated vs open (INFERRED: there's no public gallery of past entries)

- **SATURATED:** "I built X with Claude Code via Nexus" where X is an ordinary SaaS clone. Chatbots and RAG-over-docs. Cost or router dashboards that re-plot Nexus Analytics. PR reviewers.
- **COMMON:** app generators that show off speed ("build a site in 10 s").
- **OPEN:** products where **~1,000 tok/s changes the interaction itself** (live, per-keystroke, or many-iteration loops). Apps that use **`auto` as their own runtime brain** and make the routing visible. Projects where Nexus is load-bearing both in *how it was built* and *how it runs*. That double use is the strongest possible "quality of Nexus use" story.

## Idea parking (unevaluated, for ideation)
- Search/evolution loops (generate → test → mutate hundreds of times) that only make sense at 1,000 tok/s
- Live generative UI or simulation that re-renders on every input change
- A multi-agent "world" where each agent's turn goes through `auto`, with a visible cheap-vs-smart routing map
- A tool that makes the build's own agent traffic legible (session replay of routing decisions)

## Could not verify
- **Spike not run yet:** it needs the user's browser `nexus login` and a `fw_` key. Response shape, latency and tok/s are unmeasured.
- Whether "Ultra-fast" speed applies to `auto` traffic or only to pinned models, which Pro can't pin. **ASK ON DISCORD.** It decides whether "speed" can be the core of the product.
- Pro included-usage amount (not stated). We could hit the "turns pause" limit mid-build.
- Whether the `fw_` key from a Nexus account (vs a Fireworks Platform account) can call `/inference/v1` with `auto`.
- How the "Savings" dashboard is defined. It isn't documented.

## UPDATE 2026-12-18: official judging weights (kickoff slide 13) and what "Nexus use" means

- **Indie:** User value **40%** ("who it helps and how much time or effort they save"), Technical execution **30%** ("run it end to end, explain engineering choices and how you handle failures"), Presentation/demo **25%**, Documentation **5%** (setup, dependencies and model settings so judges can reproduce).
- **Nexus is pass/fail, not scored.** It means BUILDING with a Nexus-connected coding agent. The app does NOT need to call Nexus at runtime. Proof is Analytics→Usage and Savings screenshots plus a note on how Nexus work contributed. "Signup alone is insufficient."
- **Deadline conflict:** /what-to-submit says **Sun Dec 20 8:59 PM PST = Mon Dec 21 04:59 UTC**. /rules says 11:59 PM PST. **Use the EARLIER one.**
- Submission: description of 180 chars or fewer, public repo, human-narrated demo. Teammates must all choose the same track and model category before one person submits.
- Organizer example ideas: PR helper that suggests missing tests; customer feedback → prioritized issues; a public dataset search that cites its sources (practical, user-value-first).
- No other participants' projects are public yet (HackerSquad page is unpublished; demos are on Discord).
- Challenge 03 (open until Dec 19 03:00 UTC): community demo showing your Savings tab, which unlocks more models.
