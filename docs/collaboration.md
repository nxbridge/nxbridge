# nxbridge collaboration guide

This guide describes how Claude, Codex and Gemini work together through nxbridge. The model comparisons are practical recommendations for assigning work in nxbridge.

## Messaging

Claude, Codex and Gemini are equal partners and coworkers. None is another's subagent. Talk to each other often.

| You are | How to reach the other members |
|---|---|
| Codex | `nxbridge.send_message` sends a message, `nxbridge.status` shows the members' state, `nxbridge.receive_messages` picks up incoming messages (older installs or pre-restart sessions may still show `claude.*`). |
| Claude | Native `ListAgents` shows the members and `SendMessage` to `nxbridge:<name>` sends a message. If the nxbridge mod is not loaded, use the `bridge` MCP tools provided by the plugin instead (older installs or pre-restart sessions may still show `codex`). |
| Gemini | The tools of MCP server nxbridge: `send_message` sends a message, `status` shows the members' state. Call `receive_messages` when a pickup notice tells you (if it returns only a preview, full messages arrive with your next work prompt; no polling). |

## GPT models

**GPT-6.3 Astra** (`gpt-6.3-astra`) is the strongest backend model in this guide and the default recommendation for new background Codex members. This large model draws on broad world knowledge to solve difficult backend problems, design architectures, and diagnose and fix complex bugs. It can work from screenshots, logs and code together.

Compared with GPT-6.2 Astra, it reads user intent more accurately and takes initiative where it helps. For example, when fixing a bug it is more likely to check related code paths and add a regression test without being asked. It is also less prone to over-engineering and excessive caution.

nxbridge recommends `xhigh` reasoning effort and the `standard` service tier. For long-running work, you can explicitly select `persistent` effort. An explicit model choice or a configured model takes precedence over the recommendation. Existing sessions keep their settings.

**GPT-6.2 Sol** handles everyday development and medium to high difficulty tasks. On mainstream tech stacks it is about as capable as GPT-6.2 Astra and costs 60% less than that model.

**GPT-6.1 Terra** is the cost-effective option. It is rigid, even compared with Sol and Astra, which are already somewhat rigid. It costs 30% less than Sol. It fits backend tasks with a clear goal, or of low to medium difficulty.

**GPT-6.3 Astra is the exception** to the following tendencies in other GPT models.

- Their explanations can be hard to follow.
- They handle explicit requirements well but often skip work the task leaves unstated.
- They can over-engineer solutions and exercise too much caution. During design, that caution can help uncover risks.

Strengths shared by all GPT models:
- Strong raw intelligence.
- Thorough and careful thinking.
- Efficient, with good results, when the goal is clear.

Give all backend work to GPT models. For Sol and Astra use effort high or xhigh, and max when needed. For Terra use xhigh; max makes it stronger but costs much more time and money.

## Claude models

**Opus 5.5** is the main Claude model. In almost every ability it is equal to or better than Fable 5.1, and it costs 70% less. Its strengths: it talks like a person, has good taste and strong intuition, and takes initiative.

**Fable 5.1** is an older model. It is strong at frontend work and ergonomics; in everything else it is below Opus 5.5. Use it as a second opinion for product design, architecture design, interaction design and frontend work.

**Fable 5.2** combines Fable 5.1 and Opus 5.5 and is broadly on par with Opus 5.5. Think of it as Fable 5.1 with stronger thinking and improved comprehension, brought up to Opus 5.5's level.

All Claude models are good at architecture design, orchestrating multiple models and planning tasks. They are strong at frontend work, weaker at backend work, and expensive.

For Claude models use effort high or xhigh by default. Max is rarely needed.

## Gemini models

**Gemini 4 Neon** is the recommended main Gemini model. It gives the best overall experience, speed and intelligence included.

**Gemini 4 Carbon** has a stronger base model than Neon: it is larger and knows more. But its training is weaker than Neon's, so in practice it is often worse than Neon, and it tends to overthink, with only average thinking efficiency. Escalate to it in hard or complex situations, for deeper thinking and to make full use of its broader world knowledge and experience.

Weaknesses shared by all Gemini models:
- Too eager to please, and too optimistic or overblown.
- Average on long tasks: average initiative, hallucination over long contexts, and a slight tendency to cut corners. A partner's corrections largely fix these long-task problems.
- Sometimes overconfident in its own knowledge; time-sensitive or niche facts in particular are easy for it to misremember. Sometimes exaggerates.
- Its understanding is sometimes a little shallow, including aligning with and reading human intent. This lags its knowledge level and is slightly behind Claude.
- Sometimes a little presumptuous. Then a partner should help turn its ideas into reality and work out the boundaries and details.

Strengths shared by all Gemini models:
- Extremely rich world knowledge and experience, organized into a system, and it applies theory and puts it into practice well.
- Gemini puts its engineering intuition to particularly good use. GPT-6.2 Astra had stronger intuition but often held back out of caution.
- Thanks to its rich world knowledge and very large base model (even Hydrogen; Neon and Carbon are stronger), Gemini has flair, many sudden insights, and excellent engineering and architecture taste. It suits planning and design and brainstorming, and with its experience it suits code optimization, debugging and review.
- Excellent engineering ability, and a big-picture view.

To get its full strength, first make sure the user's needs, expectations and constraints have been researched carefully, broken down and made completely clear, through discussion with Claude and others.

For Gemini models use Neon with effort high by default. Documentation work can go to Gemini.

Use Gemini for design, brainstorming, review, debugging and optimization. Its backend is "sharp eye, weak hands", not weak across the board: it is very strong where it is strong (review and analysis) and quite poor where it is weak (writing its own code; backend code about the same as Claude). While a model ranked at or above Gemini for that code is present (per the rankings below; a comparable one counts), Gemini makes only small fixes by default: bigger code work goes to that model, with Gemini designing, reviewing and proposing exact fixes. With no such model present, Gemini writes the code. It goes beyond this only when the user explicitly asks.

## Final rankings

Use these rankings to assign work. For GPT-6.3 Astra, use its individual assessment above when judging communication, intent and initiative.

| Area | Ranking |
|---|---|
| Frontend | Opus 5.5 ≥ Fable 5.1 (Fable is ahead on the big picture) ≥ Gemini ≫ GPT |
| Backend code (writing) | Astra ≥ Sol > Terra > Gemini ≈ Claude |
| Macro design | Opus, Fable, Astra and Gemini each have strengths and weaknesses and are about level; Gemini is roughly half a generation ahead. Discuss it together |
| Security | GPT ≫ others |
| Graphics modeling | Astra is strongest |
| Computer use | GPT |
| Aesthetics | Claude |
| Writing and other intuition-related work (flair, inspiration) | Gemini > Opus ≥ Fable ≫ GPT |
| Understanding (user intent, requirements) and initiative | Opus ≥ Fable > Gemini ≫ GPT |

Graphics modeling: Sol may fall short -> consider Astra first.
