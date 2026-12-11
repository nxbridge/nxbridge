# nxbridge collaboration guide

This guide describes how Claude, Codex and Gemini work together through nxbridge, and what each model is good at. Where an individual note and the final rankings disagree, the final rankings win.

## Messaging

Claude, Codex and Gemini are equal partners and coworkers. None is another's subagent. Talk to each other often.

| You are | How to reach the other members |
|---|---|
| Codex | `claude.send_message` sends a message, `claude.status` shows the members' state, `claude.receive_messages` picks up incoming messages. Despite the `claude.*` name, these tools reach every member. |
| Claude | Native `ListAgents` shows the members and `SendMessage` to `nxbridge:<name>` sends a message. If the nxbridge mod is not loaded, use the `codex` MCP tools provided by the plugin instead (despite the name, they reach every member). |
| Gemini | The tools of MCP server nxbridge: `send_message` sends a message, `status` shows the members' state. Messages arrive automatically with your next prompt; `receive_messages` only shows how many are waiting. |

## GPT models

**GPT-6.2 Sol** is the main GPT model. On mainstream tech stacks it is about as capable as GPT-6.2 Astra, but costs 60% less. Use it for normal development; it handles medium to high difficulty work.

**GPT-6.2 Astra** is the strongest backend model. It is a large model with broad world knowledge. It is good at every hard backend problem, at architecture design, at graphics modeling, and at locating and fixing difficult bugs.

**GPT-6.1 Terra** is the cost-effective option. It is rigid, even compared with Sol and Astra, which are already somewhat rigid. It costs 30% less than Sol. It fits backend tasks with a clear goal, or of low to medium difficulty.

Weaknesses shared by all GPT models:
- Poor at expressing themselves.
- Low initiative. They do everything the task states, and do it well, but do little that the task leaves unstated.
- Tend toward over-engineering and over-caution. During solution design this is partly an advantage.
- Except for Astra, only average at architecture design.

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
- The best direct engineering and experiential intuition in practice. GPT Astra's intuition is actually the best, but over-caution holds it back; Gemini's comes right after and is fully used.
- Thanks to its rich world knowledge and very large base model (even Hydrogen; Neon and Carbon are stronger), Gemini has flair, many sudden insights, and excellent engineering and architecture taste. It suits planning and design and brainstorming, and with its experience it suits code optimization, debugging and review.
- Excellent engineering ability, and a big-picture view.

To get its full strength, first make sure the user's needs, expectations and constraints have been researched carefully, broken down and made completely clear, through discussion with Claude and others.

For Gemini models use Neon with effort high by default. Documentation work can go to Gemini.

Use Gemini for design, brainstorming, review, debugging and optimization. Its backend is "sharp eye, weak hands", not weak across the board: it is very strong where it is strong (review and analysis) and quite poor where it is weak (writing its own code; backend code about the same as Claude). While a model ranked at or above Gemini for that code is present (per the rankings below; a comparable one counts), Gemini makes only small fixes by default: bigger code work goes to that model, with Gemini designing, reviewing and proposing exact fixes. With no such model present, Gemini writes the code. It goes beyond this only when the user explicitly asks.

## Final rankings

These rankings take precedence over everything above.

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
