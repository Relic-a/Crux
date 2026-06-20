# Crux — Technical Specification

An AI-powered learning map generator. A user describes a topic; a swarm of AI agents (planner + parallel writers) produces a complete, interactive, single-file HTML learning experience with sidebar navigation, rendered markdown, LaTeX, tables, and diagrams.

This spec is implementation-ready: it contains prompt templates, JSON schemas, code structure, and concrete library choices.

---

## 1. System Architecture & Data Flow

### Pipeline (linear head, parallel middle, linear tail)

```
User topic (string)
        │
        ▼
┌──────────────────┐
│  Planner Agent   │  model: deepseek/deepseek-v4-pro (OpenRouter)
│  (one call)      │  → emits a JSON "learning plan"
└──────────────────┘
        │  plan.json (chapters + subchapters + content briefs)
        ▼
┌──────────────────────────────────────────────┐
│  Writer Agents  (N workers, run in PARALLEL) │  model: deepseek/deepseek-v4-pro
│  one writer per chapter                       │  → each emits one markdown document
└──────────────────────────────────────────────┘
        │  markdown[0..N-1]
        ▼
┌──────────────────────────────────────────────┐
│  Assembly                                     │
│  - server-side render MD→HTML (marked)      │
│  - inject chapters into HTML template shell │
│  - bundle KaTeX + Mermaid client renderers   │
│  - emit single self-contained .html file     │
└──────────────────────────────────────────────┘
        │
        ▼
   output/<slug>.html   (open in any browser, offline-capable)
```

### Key data shapes (flowed between stages)

- **Stage A→B:** a `Plan` object (JSON), one writer spawned per `chapter`.
- **Stage B→C:** an array `{ id, title, markdownHtml }` per chapter (markdown pre-rendered to HTML at assembly time so the browser does no markdown parsing).
- **Stage C→output:** one HTML file. The browser only runs KaTeX (math post-processing), Mermaid (diagram rendering), and navigation logic.

### Non-negotiable design decisions

1. **Single self-contained HTML output.** All CSS/JS inlined or via stable CDNs. No build artifacts required to view the result. This is the "framework-agnostic, most efficient" choice: a static document.
2. **Server-side markdown rendering.** The orchestrator renders markdown to HTML with `marked` during assembly. The client only does KaTeX + Mermaid post-processing and navigation. This minimizes client CPU and avoids a client-side markdown parser.
3. **Node.js orchestrator.** Chosen for JSON-native handling, shared `marked` library between server and (potential) client, and easy single-file HTML emission. No framework required for the frontend.
4. **API key via environment only.** `process.env.OPENROUTER_API_KEY`. Never hardcoded, never logged, never written into the output HTML. The provided key is loaded at runtime from `.env` (gitignored). See §11.
5. **Topic-agnostic.** No topic-specific logic anywhere; the planner prompt is parameterized by `{{topic}}` only.

---

## 2. File Structure

```
Crux/
├── package.json
├── .env                   # gitignored; holds OPENROUTER_API_KEY (provided separately)
├── .env.example
├── .gitignore
├── src/
│   ├── orchestrator.js          # entry: run(topic) → output HTML path
│   ├── agents/
│   │   ├── openrouter.js        # shared OpenRouter client (chat.completions wrapper)
│   │   ├── planner.js           # plan(topic) → Plan JSON
│   │   └── writer.js            # writeChapter(chapter) → markdown string
│   ├── prompts/
│   │   ├── planner.prompt.txt   # planner template ({{topic}}, {{learnerContext}})
│   │   └── writer.prompt.txt    # writer template ({{chapterBrief}})
│   ├── schemas/
│   │   ├── plan.schema.json     # JSON Schema for the Plan (validation)
│   │   └── plan.example.json    # a worked example for reference/testing
│   ├── assembly/
│   │   ├── assemble.js          # buildHTML(plan, chaptersHtml[]) → string
│   │   ├── renderMarkdown.js    # marked config + KaTeX-aware extensions
│   │   └── template.html        # HTML shell with sidebar + content mount point
│   ├── assets/
│   │   ├── styles.css          # dark reddish/arxiv theme
│   │   ├── app.js               # client: nav, KaTeX, Mermaid, scroll spy
│   │   └── vendor.loader.js    # CDN loader for marked/KaTeX/Mermaid (optional fallback)
│   └── utils/
│       ├── retry.js            # exponential backoff retry
│       ├── concurrency.js     # p-limit-style semaphore
│       ├── slugify.js
│       └── logger.js           # structured logs; redacts API key
├── output/                    # generated maps (one .html per run); gitignored
└── scripts/
    └── validate-plan.js        # validates a Plan against plan.schema.json
```

`package.json` dependencies: `marked`, `marked-katex-extension` (or `marked-gfm-kojax`), `ajv` (schema validation), `dotenv`, `p-limit` (concurrency). Dev: none required (no build step).

The orchestrator inlines `assets/styles.css` and `assets/app.js` into the output HTML at assembly time, so the final file is fully self-contained. KaTeX and Mermaid are loaded from CDN in the template (with `crossorigin`), which keeps the output file small while remaining offline-resilient if cached; a documented switch can inline them too.

---

## 3. Planner Agent Design

### 3.1 Call parameters

- `model`: `deepseek/deepseek-v4-pro` (use the OpenRouter model slug `deepseek/deepseek-v4-pro` exactly as it appears in OpenRouter's model list at runtime. If unavailable, fall back is out of scope; surface the error.)
- `temperature`: 0.6 (enough variety in chapter framing, low enough for stable JSON structure)
- `response_format`: `{ "type": "json_object" }` (forces valid JSON output; required for reliable parsing)
- `messages`: one `system` message (the pedagogical mandate + schema) and one `user` message (the topic + learner context). See prompt below.

### 3.2 Planner prompt template (`src/prompts/planner.prompt.txt`)

```
SYSTEM
You are a senior learning scientist and curriculum architect. You design complete, multi-chapter learning maps that are genuinely educational — not information dumps.

PEDAGOGICAL PRINCIPLES YOU MUST ENCODE IN THE PLAN:
1. Progressive difficulty. Chapters escalate through Bloom's taxonomy (Remember → Understand → Apply → Analyze → Evaluate → Create). Assign each chapter and subchapter a `difficulty` from 1 (gentle orientation) to 5 (challenging synthesis at ZPD edge). The sequence must be monotonically non-decreasing in expected difficulty, with deliberate small jumps.
2. Scaffolding via prerequisites. Every chapter lists `prerequisiteChapters` (ids of chapters that must come before). Never assume knowledge not yet taught. Chapter 1 has none.
3. Active recall triggers. Every subchapter `brief` MUST specify at least one concrete active recall trigger (a specific question, exercise, or self-test) that the writer is required to embed in the content. Name it explicitly in the brief.
4. Misconception targeting. For every chapter, list 2–3 specific, common misconceptions in `misconceptionsToAddress`. The writer will correct each explicitly.
5. Worked examples with fading. Early chapters (difficulty 1–2): fully worked examples. Mid (3): partial examples with gaps. Late (4–5): independent problems only. State the fading level in each chapter's `teachingApproach`.
6. Interleaving. When the topic spans distinct subskills, interleave them across subchapters rather than blocking all of one kind together.
7. Cognitive load management. Each subchapter targets roughly 25–40 minutes of focused work. Split larger ideas. Chapters typically have 3–6 subchapters.
8. Challenge point framework. Target tasks at the edge of the learner's current ability (Vygotsky's ZPD): roughly 15% expected failure rate, not trivial recall and not impossible. The `difficulty` score encodes this.
9. Generative learning. At least one subchapter per chapter must ask the learner to produce something (an explanation, a diagram, a derivation, code) rather than only consume.
10. Coherence and signposting. Each chapter `summary` must explain why it appears where it does in the sequence and what it unlocks next.

CONTENT BRIEF QUALITY: Each subchapter `brief` is the single most important field. It is the writer's complete instruction. It must specify: scope, the key concepts by name, the depth/nuance required, 1–2 concrete examples or analogies, the required active recall trigger(s), and any notation conventions. Vague briefs produce vague chapters — be specific and concrete.

TOPIC-AGNOSTIC: You do not know the domain in advance. Adapt notation, example style, and exercise type to whatever the topic is (math, programming, history, science, a craft, etc.). Never assume a specific field's conventions; infer them from the topic.

OUTPUT CONTRACT:
- Return ONLY a single valid JSON object. No prose, no markdown fences, no commentary before or after.
- The JSON must parse cleanly with `JSON.parse`.
- Conform exactly to the SCHEMA below. Use the exact key names. No extra top-level keys.

SCHEMA:
{
  "title": "string — learning map title, concrete and specific to the topic",
  "description": "string — 2–4 sentence overview: what the learner will be able to do after finishing",
  "targetAudience": "string — assumed prior knowledge level the map is calibrated to",
  "prerequisites": ["string — assumed prior knowledge the learner has before starting"],
  "estimatedHours": "number — total realistic study time",
  "chapters": [
    {
      "id": "string — e.g. 'ch01', zero-padded, unique, ordered",
      "title": "string — chapter title",
      "summary": "string — what this chapter covers and WHY it is here in the sequence",
      "difficulty": "number — 1..5",
      "estimatedMinutes": "number — sum of subchapter minutes",
      "learningObjectives": ["string — measurable 'learner can ...' statements, 2–5"],
      "prerequisiteChapters": ["string — chapter id, or [] for ch01"],
      "teachingApproach": "string — concrete: e.g. 'fully worked examples with step-by-step annotation; fade to 1 guided example at the end'",
      "interleavingNotes": "string — how subskills are interleaved, or 'n/a' if single-skill",
      "misconceptionsToAddress": ["string — specific misconception, 2–3"],
      "unlocksNext": "string — what capability the next chapter depends on from this one",
      "subchapters": [
        {
          "id": "string — e.g. 'ch01-s01', unique",
          "title": "string — subchapter title",
          "brief": "string — DETAILED content brief: scope, key concepts by name, required depth, 1–2 examples/analogy, notation, and the REQUIRED active recall trigger(s) the writer must embed",
          "difficulty": "number — 1..5, ≤ chapter difficulty + 1",
          "estimatedMinutes": "number — 25..40",
          "keyConcepts": ["string — named concepts the writer must cover"],
          "requiredActiveRecallTriggers": ["string — specific question/exercise the writer MUST embed"],
          "isGenerative": "boolean — true if this subchapter asks the learner to produce something"
        }
      ]
    }
  ]
}

SCALE: Produce between 5 and 9 chapters. Each chapter 3–6 subchapters. Calibrate total length to a realistic, completable learning map (roughly 6–25 hours total). Do not pad; do not truncate.

USER
TOPIC: {{topic}}
{{learnerContext}}
```

`learnerContext` is optional; if absent, the orchestrator omits that line. If present, it is rendered as `LEARNER CONTEXT: {{learnerContext}}`.

### 3.3 JSON output schema (formal, for `src/schemas/plan.schema.json`)

The orchestrator validates the planner's JSON with `ajv` against this schema before spawning writers. On validation failure, the planner call is retried up to 3 times (§6). If still failing, the raw JSON is dumped to `output/<slug>.plan.debug.json` and the run aborts with a clear error.

```json
{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "title": "CruxPlan",
  "type": "object",
  "required": ["title","description","targetAudience","prerequisites","estimatedHours","chapters"],
  "additionalProperties": false,
  "properties": {
    "title": { "type": "string", "minLength": 3 },
    "description": { "type": "string", "minLength": 20 },
    "targetAudience": { "type": "string" },
    "prerequisites": { "type": "array", "items": { "type": "string" } },
    "estimatedHours": { "type": "number", "minimum": 1 },
    "chapters": {
      "type": "array",
      "minItems": 5,
      "maxItems": 12,
      "items": {
        "type": "object",
        "required": ["id","title","summary","difficulty","estimatedMinutes","learningObjectives","prerequisiteChapters","teachingApproach","misconceptionsToAddress","subchapters"],
        "additionalProperties": false,
        "properties": {
          "id": { "type": "string", "pattern": "^ch\\d{2}$" },
          "title": { "type": "string", "minLength": 3 },
          "summary": { "type": "string", "minLength": 20 },
          "difficulty": { "type": "integer", "minimum": 1, "maximum": 5 },
          "estimatedMinutes": { "type": "number", "minimum": 20 },
          "learningObjectives": { "type": "array", "minItems": 2, "items": { "type": "string" } },
          "prerequisiteChapters": { "type": "array", "items": { "type": "string", "pattern": "^ch\\d{2}$" } },
          "teachingApproach": { "type": "string", "minLength": 10 },
          "interleavingNotes": { "type": "string" },
          "misconceptionsToAddress": { "type": "array", "minItems": 2, "maxItems": 5, "items": { "type": "string" } },
          "unlocksNext": { "type": "string" },
          "subchapters": {
            "type": "array",
            "minItems": 3,
            "maxItems": 8,
            "items": {
              "type": "object",
              "required": ["id","title","brief","difficulty","estimatedMinutes","keyConcepts","requiredActiveRecallTriggers","isGenerative"],
              "additionalProperties": false,
              "properties": {
                "id": { "type": "string", "pattern": "^ch\\d{2}-s\\d{2}$" },
                "title": { "type": "string", "minLength": 3 },
                "brief": { "type": "string", "minLength": 80 },
                "difficulty": { "type": "integer", "minimum": 1, "maximum": 5 },
                "estimatedMinutes": { "type": "number", "minimum": 15, "maximum": 50 },
                "keyConcepts": { "type": "array", "minItems": 2, "items": { "type": "string" } },
                "requiredActiveRecallTriggers": { "type": "array", "minItems": 1, "items": { "type": "string" } },
                "isGenerative": { "type": "boolean" }
              }
            }
          }
        }
      }
    }
  }
}
```

### 3.4 Difficulty progression rules (enforced by prompt + checked post-validation)

- The sequence of `chapter.difficulty` across the chapters array must be non-decreasing overall (allowing equal consecutive values), starting no higher than 2 and ending no lower than 3.
- Within a chapter, `subchapter.difficulty` may vary by at most ±1 around the chapter's difficulty; the chapter's first subchapter is never above the chapter difficulty (orient first), and at least one subchapter reaches the chapter's stated difficulty.
- The orchestrator runs a `validateProgression(plan)` check (in `scripts/validate-plan.js` or inline) after schema validation. On violation, the planner is retried with a focused correction note appended: `"Your difficulty progression violated rule X. Re-emit the full JSON with a monotonic non-decreasing chapter difficulty starting ≤2 and ending ≥3."` This keeps the run resilient without expanding scope.

---

## 4. Writer Agent Design

### 4.1 Call parameters

- `model`: `deepseek/deepseek-v4-pro` (OpenRouter slug used verbatim; if the slug differs at runtime, surface the error rather than guessing).
- `temperature`: 0.5 (consistency and accuracy for technical/LaTeX content).
- `response_format`: none (free-form markdown). Optionally `max_tokens` set high (e.g. 8000) to avoid truncation mid-chapter.
- One call per chapter. The chapter's full JSON (with all subchapters and briefs) is injected as the `{{chapterBrief}}`.

### 4.2 Writer prompt template (`src/prompts/writer.prompt.txt`)

```
SYSTEM
You are an expert educator and technical writer. You produce genuinely educational content, not information dumps. You write one chapter of a larger learning map.

You are given a CHAPTER BRIEF in JSON. It specifies the chapter's difficulty, teaching approach, misconceptions to address, and — for each subchapter — a detailed content brief plus the REQUIRED active recall triggers the writer MUST embed.

HARD OUTPUT RULES:
1. Output ONLY markdown. No JSON, no commentary, no HTML wrapper, no leading/trailing prose outside the markdown. Begin immediately with the chapter title as a level-1 heading: `# <Chapter Title>`.
2. Structure: `# Chapter Title` → a 2–3 sentence orientation that connects to prerequisite chapters (named explicitly) and previews what the learner will be able to do. Then one `## <Subchapter Title>` section per subchapter, in the brief's order. Then a final `## Checkpoint` section. Then `## What's Next` (1–2 sentences linking to the next chapter if known).
3. Render ALL mathematics with LaTeX. Inline math: `$...$`. Display math: `$$...$$` on its own line. Use only KaTeX-supported commands (KaTeX covers the vast majority of common LaTeX math; avoid obscure packages). For history/qualitative topics with no math, simply omit. Do not use `$$` for emphasis; only for math.
4. Use GitHub-flavored markdown tables (`| ... |`) for any structured/relational data, comparisons, parameter lists, etc. Keep tables narrow enough to render on a phone (≤5 columns when possible).
5. Diagrams: where a visual aids understanding (relationships, flows, state machines, taxonomies, decision trees), embed a Mermaid code block fenced with ` ```mermaid `. For pure geometry/plots that Mermaid cannot express well, embed a hand-written inline SVG inside a code block fenced with ` ```svg ` (the renderer will inline it as raw SVG). Prefer Mermaid. Use diagrams sparingly — only when they genuinely clarify; do not decorate.
6. ACTIVE RECALL: Embed EVERY trigger listed in `requiredActiveRecallTriggers` for each subchapter, in place, as a clearly marked block. Use this callout format: a blockquote beginning with `> 🟥 Active recall:` followed by the question/exercise. The learner should be able to answer without scrolling ahead. For generative subchapters (`isGenerative: true`), the recall block asks the learner to produce something (explain/derive/draw/code) before reading a hidden "reveal".
7. REVEALS: After each active recall exercise, provide a collapsible answer. Use the HTML details element so it stays collapsed in static rendering: `<details><summary>Reveal answer</summary>...explanation...</details>`. The learner should attempt first.
8. MISCONCEPTIONS: For each item in `misconceptionsToAddress`, include a callout: `> ⚠️ Common pitfall: <misconception> → <corrected understanding>`. Place each near the relevant subchapter.
9. DIFFICULTY DISCIPLINE: Hold the chapter at the stated `difficulty`. Do NOT simplify below it (no trivializing, no skipping the hard parts, no softening notation). Do NOT exceed it (no advanced asides that assume later material, no rabbit holes). The content must STRETCH the learner at the stated level. If the brief says difficulty 4, the worked examples fade and the exercises demand independent reasoning; do not hand-hold. If difficulty 1–2, give fully worked, annotated examples and gentle checks.
10. WORKED EXAMPLES FADING: follow the chapter's `teachingApproach` exactly. Early subchapters: fully worked step-by-step. Later subchapters in the same chapter: reduce scaffolding toward independent problems, as the approach dictates.
11. NOTATION: infer the field's conventions from the topic (the planner already chose them). Be consistent within the chapter. Define every symbol on first use.
12. COVERAGE: cover every `keyConcept` named in each subchapter brief. Do not omit any. Do not add unrelated advanced topics.
13. LENGTH: ~2000–6000 words for a chapter. Do not pad. Do not truncate. If a subchapter brief is large, write it fully; subchapters are the unit of completeness.
14. END OF CHAPTER: the `## Checkpoint` section contains 2–4 short active-recall questions covering the chapter's main objectives, plus one short `**Apply**` exercise synthesizing the chapter. The `## What's Next` section is 1–2 sentences.

TONE: precise, warm, scholarly. Like an excellent textbook chapter, not a blog post. Second person ("you") is fine.

USER
CHAPTER BRIEF (JSON):
```json
{{chapterBrief}}
```

Write the chapter markdown now. Remember: begin immediately with `# <Chapter Title>` and output ONLY markdown.
```

### 4.3 Subchapter injection

The orchestrator serializes the chapter object (the whole chapter, including its `subchapters` array and pedagogical fields) as pretty-printed JSON and substitutes it for `{{chapterBrief}}`. This gives the writer the difficulty, teaching approach, misconceptions, and per-subchapter briefs + required triggers in one structured payload. The writer prompt's hard rules reference these fields by name, so the writer can read them directly from the JSON.

### 4.4 Difficulty/challenge maintenance (enforced)

The writer prompt above is the primary enforcement. The orchestrator does **not** post-edit content for difficulty (that would be a second model call out of scope), but it does two cheap guards:
- **Truncation guard:** if the returned markdown is shorter than ~1200 words for a 3+ subchapter chapter, the writer is retried once with note: `"Your output was unusually short. Re-emit the full chapter without truncation."`
- **Required-trigger presence guard:** a regex scan confirms each `requiredActiveRecallTriggers[i]` topic appears at least once (via a loose keyword match on the trigger's noun phrase). Missing triggers trigger one retry with note listing the missing trigger topics. This is heuristic and permissive (false negatives tolerated) to avoid over-engineering.

---

## 5. Frontend Spec

### 5.1 Recommended approach: plain HTML + vanilla JS, server-rendered markdown

Rationale: the output is a static document whose content is fully known at generation time. A SPA framework (React/Vue/Svelte) would add bundle weight, a build step, and hydration complexity for zero interactivity benefit beyond what vanilla JS provides. The interactive surface is small: sidebar nav, scroll-spy, next/previous buttons, KaTeX rendering, Mermaid rendering, collapsible `<details>`. All of this is ~150 lines of vanilla JS. **Plain HTML + vanilla JS is the most efficient choice.**

### 5.2 HTML template structure (`src/assembly/template.html`)

```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>{{title}} — Crux Learning Map</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/katex.min.css" crossorigin />
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.min.css" crossorigin />
  <!-- INLINED STYLES -->
  <style id="crux-styles">__STYLES__</style>
</head>
<body>
  <aside class="sidebar" id="sidebar">
    <div class="brand">
      <span class="brand-mark">✕</span><span class="brand-name">Crux</span>
    </div>
    <details class="meta" open>
      <summary>{{title}}</summary>
      <p class="desc">{{description}}</p>
      <p class="meta-row"><b>Audience:</b> {{targetAudience}}</p>
      <p class="meta-row"><b>Prerequisites:</b> {{prerequisites}}</p>
      <p class="meta-row"><b>Est. time:</b> {{estimatedHours}} h</p>
    </details>
    <nav class="toc" id="toc">__TOC__</nav>
  </aside>

  <main class="content" id="content">
    <article id="chapters-mount">__CHAPTERS_HTML__</article>
  </main>

  <button class="sidebar-toggle" id="sidebar-toggle" aria-label="Toggle sidebar">☰</button>

  <!-- KaTeX auto-render + Mermaid -->
  <script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/katex.min.js" crossorigin></script>
  <script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/contrib/auto-render.min.js" crossorigin onload="window.__katexReady=true"></script>
  <script defer src="https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.min.js" crossorigin onload="window.__mermaidReady=true"></script>

  <script id="crux-app">__APP_JS__</script>
</body>
</html>
```

`__TOC__` is generated from the plan: nested `<details>` per chapter with `<a href="#chXX">` links, and per-subchapter `<a href="#chXX-sYY">` links. Each TOC chapter entry shows the difficulty as a small badge (`d1`–`d5`).

`__CHAPTERS_HTML__` is the server-rendered HTML for every chapter concatenated. Each chapter is wrapped: `<section class="chapter" id="chXX" data-chapter="N" data-total="{{totalChapters}}"> ... <nav class="chapter-nav"><a class="prev" ...>← Previous: ...</a><a class="next" ...>Next: ... →</a></nav></section>`.

### 5.3 Markdown rendering (server-side, `src/assembly/renderMarkdown.js`)

Use `marked` with GFM (tables, strikethrough, task lists) enabled:

```js
const { Marked } = require('marked');
const markedGfm = require('marked-gfm-table'); // or built-in gfm option
const katexExtension = require('marked-katex-extension'); // robust $..$$ math handling

const marked = new Marked();
marked.use({ gfm: true, breaks: false });
marked.use(katexExtension({ throwOnError: false, output: 'html' }));

function render(md) {
  // Pre-process: protect <details> blocks and ```svg fences from marked's HTML passthrough.
  // 1. Replace ```svg\n...``` blocks with raw <div class="svg-frame">SVG-CONTENT</div> via placeholder tokens.
  // 2. Replace ```mermaid\n...``` blocks with <pre class="mermaid">CODE</pre> tokens (Mermaid renders these client-side).
  // 3. Render the rest with marked.
  // 4. Restore tokens.
  return marked.parse(md);
}
```

Why `marked-katex-extension`: it correctly distinguishes inline `$..$` from display `$$..$$` and avoids the classic marked+KaTeX pitfall of double-processing escaped backslashes. It emits KaTeX-ready HTML; the client `auto-render` then walks the DOM and renders math spans (this is the standard, reliable path and handles edge cases the extension misses).

### 5.4 LaTeX rendering (client-side, KaTeX)

Use KaTeX (not MathJax): far smaller, far faster, sufficient coverage for learning content. The `contrib/auto-render.min.js` extension scans the DOM and renders `$..$` and `$$..$$`. Configure:

```js
// in app.js
function renderMath() {
  if (!window.renderMathInElement || !window.__katexReady) return;
  renderMathInElement(document.getElementById('content'), {
    delimiters: [
      { left: '$$', right: '$$', display: true },
      { left: '$',  right: '$',  display: false },
    ],
    throwOnError: false,
    ignoredTags: ['script','noscript','style','textarea','pre','code'],
    ignoredClasses: ['mermaid','svg-frame'],
  });
}
```

`app.js` waits for both `__katexReady` and `__mermaidReady` (set by the `onload` handlers above), then runs `renderMath()` and `renderDiagrams()` once on initial load, and re-runs `renderMath()` after each navigation show/hide (since sections are toggled by display, not removed, math persists). A small retry loop covers CDN load timing.

### 5.5 Tables and graphs styling

**Tables** (`assets/styles.css`):
```css
.content table { border-collapse: collapse; width: 100%; margin: 1.25em 0; font-size: 0.92em; overflow-x: auto; display: block; }
.content th, .content td { border: 1px solid var(--border); padding: 0.5em 0.75em; text-align: left; vertical-align: top; }
.content th { background: var(--surface-2); color: var(--accent); font-weight: 600; }
.content tr:nth-child(even) td { background: var(--surface-1); }
.content td code { white-space: nowrap; }
```

**Graphs/diagrams:**
- Mermaid: initialized in `app.js` with a dark theme matching Crux: `mermaid.initialize({ startOnLoad: false, theme: 'dark', themeVariables: { primaryColor: '#3a2a22', primaryTextColor: '#f5ede3', lineColor: '#d65a3e', background: '#1a1413' } })`. Each `<pre class="mermaid">` is found and rendered with `mermaid.run({ nodes: [...pres] })`.
- Inline SVG: the `svg-frame` div is left as-is; SVGs inherit `currentColor` and `var(--accent)` via CSS so they match the theme. Writers are instructed (writer prompt §5.2.5) to use `currentColor`-based strokes.

### 5.6 Navigation logic (`app.js`)

- **Sidebar/TOC:** clicking a TOC link smooth-scrolls to the section (`scroll-behavior: smooth` on `html` + `scroll-margin-top` on sections to clear any sticky header). The current section is highlighted by a scroll-spy: on `scroll`, find the last section whose top is above `scrollY + 40`, set `aria-current="true"` on its TOC link and others to false.
- **Next/Previous (in-chapter, bottom of each chapter):** the assembly already emits the `<nav class="chapter-nav">` with `href` to the previous/next chapter `#chXX`. These are plain anchor links; clicking smooth-scrolls. The first chapter's "Previous" is omitted; the last chapter's "Next" is omitted (or shows "End of map").
- **Sidebar toggle (mobile):** the `#sidebar-toggle` button toggles `.sidebar.open` and a body class `.nav-collapsed` for ≥1024px layouts (sidebar fixed left, content shifted right by its width). Below 1024px, sidebar is off-canvas by default and slides in.
- **Initial view:** on load, scroll to `#ch01` and expand its TOC `<details>`.
- **Keyboard:** `ArrowLeft` = previous chapter, `ArrowRight` = next chapter (bound only when focus is in the content area, not in inputs — there are none, so safe).

---

## 6. Orchestration Logic

### 6.1 OpenRouter client (`src/agents/openrouter.js`)

OpenRouter is OpenAI-compatible. Endpoint: `https://openrouter.ai/api/v1/chat/completions`. The key is read from `process.env.OPENROUTER_API_KEY` only.

```js
// src/agents/openrouter.js
async function chat({ model, messages, temperature, responseFormat, maxTokens, signal }) {
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.OPENROUTER_API_KEY}`,
      'Content-Type': 'application/json',
      // Optional, recommended by OpenRouter:
      'HTTP-Referer': 'https://crux.local',   // or omit
      'X-Title': 'Crux',
    },
    body: JSON.stringify({
      model,
      messages,
      temperature,
      ...(responseFormat ? { response_format: responseFormat } : {}),
      ...(maxTokens ? { max_tokens: maxTokens } : {}),
    }),
    signal,
  });
  if (!res.ok) {
    const text = await res.text();
    const err = new Error(`OpenRouter ${res.status}: ${text.slice(0, 500)}`);
    err.status = res.status; err.body = text;
    throw err;
  }
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error('OpenRouter: empty content in response');
  return content; // string
}
```

Never log the `Authorization` header or the key. The logger redacts any string matching `sk-or-v1-...`.

### 6.2 Planner (`src/agents/planner.js`)

```js
async function plan(topic, learnerContext) {
  const sys = readPrompt('planner.prompt.txt'); // contains the SYSTEM body + SCHEMA + USER skeleton
  // Split: the template's SYSTEM block is the pedagogical mandate + schema; the USER block holds {{topic}}/{{learnerContext}}.
  const messages = [
    { role: 'system', content: SYS_PART },
    { role: 'user',   content: `TOPIC: ${topic}\n` + (learnerContext ? `LEARNER CONTEXT: ${learnerContext}` : '') },
  ];
  return withRetry(async () => {
    const raw = await chat({
      model: 'deepseek/deepseek-v4-pro',
      messages, temperature: 0.6,
      responseFormat: { type: 'json_object' },
      maxTokens: 6000,
    });
    const obj = JSON.parse(raw);                // throw on bad JSON → retry
    validateSchema(obj);                        // ajv → throw on violation → retry
    validateProgression(obj);                    // §3.4 → throw on violation → retry (with focused note)
    return obj;
  }, { retries: 3, backoffBaseMs: 1500, onRetry: noteForNextAttempt });
}
```

### 6.3 Parallel writers (`src/agents/writer.js` + orchestrator)

Run all writers concurrently, but cap concurrency to respect OpenRouter rate limits and avoid thundering-herd failures. Use `p-limit` (a 2KB dependency) for a clean semaphore.

```js
// orchestrator.js
const pLimit = require('p-limit');
const limit = pLimit(5);   // 5 concurrent writers; tunable, see §6.6

async function writeAllChapters(plan) {
  const tasks = plan.chapters.map((ch, i) => limit(async () => {
    const md = await writeChapter(ch, i, plan.chapters.length);
    return { id: ch.id, title: ch.title, index: i, total: plan.chapters.length,
             html: renderMarkdown(md), prev: plan.chapters[i-1], next: plan.chapters[i+1] };
  }));
  return Promise.allSettled(tasks);   // allSettled so one failure does not reject the array
}
```

`writeChapter`:
```js
async function writeChapter(chapter, index, total) {
  const briefJson = JSON.stringify(chapter, null, 2);
  const messages = [
    { role: 'system', content: WRITER_SYSTEM_PART },   // the hard rules
    { role: 'user',   content: `CHAPTER BRIEF (JSON):\n\`\`\`json\n${briefJson}\n\`\`\`\n\nWrite the chapter markdown now. Begin immediately with \`# <Chapter Title>\` and output ONLY markdown.` },
  ];
  return withRetry(async () => {
    const md = await chat({
      model: 'deepseek/deepseek-v4-pro',
      messages, temperature: 0.5,
      maxTokens: 8000,
    });
    guardTruncation(md, chapter);            // §4.4 → throw → retry
    guardRequiredTriggers(md, chapter);     // §4.4 → throw → retry (permissive)
    return md;
  }, { retries: 2, backoffBaseMs: 2000, onRetry: noteForNextAttempt });
}
```

### 6.4 Error handling for failed agents

- **Transient (network, 429, 5xx, empty content):** retry with exponential backoff (`1.5s * 2^n` jittered), up to the configured retries. `withRetry` (`src/utils/retry.js`) classifies by `err.status`.
- **Hard schema/progression violation (planner):** retry up to 3 times, appending a focused correction note to the user message each attempt (§3.4, §6.2).
- **Writer content guards fail (§4.4):** retry once with focused note.
- **Writer still fails after retries:** `Promise.allSettled` keeps the rejection. The orchestrator does NOT abort the whole map. For the failed chapter it emits a placeholder section:

```html
<section class="chapter chapter--failed" id="chXX" data-chapter="N" data-total="T">
  <h1><Chapter Title></h1>
  <div class="callout callout--error">
    <p>This chapter could not be generated after retries. The planner's brief was valid; the writer agent failed.
       You can re-run this single chapter with: <code>node src/orchestrator.js --regen chXX --topic "&lt;same topic&gt;"</code>
       (or simply re-run the whole map).</p>
    <details><summary>Planner brief (for manual regeneration)</summary><pre>{{briefJson}}</pre></details>
  </div>
  <nav class="chapter-nav">__prev__/__next__</nav>
</section>
```

The placeholder preserves navigation (prev/next still link to neighbors) so the map remains usable end-to-end. A run-summary log lists which chapters failed and why (redacted). The orchestrator's exit code is non-zero if any chapter failed, so CI/automation can detect partial runs.

- **Total planner failure (cannot produce valid JSON in 3 retries):** abort. Dump the raw planner outputs to `output/<slug>.planner.debug.json` (array of attempts, key redacted) for diagnosis. Exit code 2.

### 6.5 Assembly into single HTML (`src/assembly/assemble.js`)

```js
function buildHTML(plan, chapterResults) {
  const toc = buildTOC(plan);
  const chaptersHtml = chapterResults.map(r => wrapChapterSection(r)).join('\n');
  const styles = fs.readFileSync('src/assets/styles.css','utf8');
  const appJs  = fs.readFileSync('src/assets/app.js','utf8');
  let tpl = fs.readFileSync('src/assembly/template.html','utf8');
  tpl = tpl
    .replace('{{title}}', esc(plan.title))
    .replace('{{description}}', esc(plan.description))
    .replace('{{targetAudience}}', esc(plan.targetAudience))
    .replace('{{prerequisites}}', esc(plan.prerequisites.join(', ')))
    .replace('{{estimatedHours}}', plan.estimatedHours)
    .replace('__TOC__', toc)
    .replace('__CHAPTERS_HTML__', chaptersHtml)
    .replace('__STYLES__', styles)
    .replace('__APP_JS__', appJs);
  return tpl;   // single self-contained string
}
```

`wrapChapterSection` wraps the rendered HTML in the `<section class="chapter" id="chXX" data-chapter="N" data-total="T">` shell and appends the `chapter-nav` with prev/next anchors computed from neighbors. `esc` HTML-escapes metadata for the head/meta panel. The chapter HTML body (from marked) is trusted (it came from a model; the spec accepts this trust model — see §11.2 for the note on not running the output as code).

Output written to `output/<slug>-<timestamp>.html` and a stable symlink `output/<slug>.html` (slug = `slugify(topic)`).

### 6.6 Concurrency & rate limits

- Default concurrency: 5 writers. Rationale: large maps (9 chapters × up to ~8k tokens output) stay well under typical OpenRouter per-minute quotas while completing in roughly one writer's latency (parallel), not N×. Tunable via `CRUX_CONCURRENCY` env.
- On a `429 Too Many Requests` from any writer, `withRetry` backs off and the semaphore (`p-limit`) naturally stalls the rest; no global abort. This is simpler and more robust than a token-bucket.
- Total in-flight OpenRouter requests at peak: 1 (planner, already done) + 5 (writers). Safe.

---

## 7. Styling — Dark reddish/arxiv aesthetic

### 7.1 Color tokens (`:root` in `src/assets/styles.css`)

Warm, low-glare dark palette with arxiv-red accents. Backgrounds are warm-dark (slight brown-black, not neutral gray), text is warm off-white, accent is arxiv red.

```css
:root {
  /* surfaces (warm dark, not zinc) */
  --bg-0: #1a1413;     /* page background */
  --bg-1: #211512;   /* content background, slightly lifted */
  --surface-1: #241a16;  /* table even rows, code blocks */
  --surface-2: #2e2117;  /* th, sidebar hover */
  --sidebar-bg: #15100e;
  --border: #3a2a22;
  --border-soft: #2c2010;

  /* text */
  --text: #f5ede3;       /* warm off-white body */
  --text-muted: #a89484;  /* secondary text */
  --text-dim: #8a7a6e;    /* tertiary, captions */

  /* accents (arxiv red family) */
  --accent: #d65a3e;          /* primary accent: links, active toc, brand */
  --accent-strong: #e8624d;   /* hover, focused */
  --accent-deep: #b31b1b;     /* arxiv red, used sparingly for the brand mark */
  --accent-soft: rgba(214,90,62,0.12);

  /* semantic */
  --ok: #7fa650;
  --warn: #d9a441;
  --err: #c8442c;

  /* layout */
  --sidebar-w: 320px;
  --content-max: 880px;
  --radius: 6px;
  --shadow: 0 2px 8px rgba(0,0,0,0.4);

  /* type */
  --font-body: 'Source Serif 4', 'Source Serif Pro', Georgia, 'Times New Roman', serif;
  --font-ui: 'Inter', system-ui, -apple-system, 'Segoe UI', sans-serif;
  --font-mono: 'JetBrains Mono', 'Fira Code', ui-monospace, Menlo, monospace;
}

html { scroll-behavior: smooth; }
body { margin: 0; background: var(--bg-0); color: var(--text);
       font-family: var(--font-body); font-size: 18px; line-height: 1.6;
       -webkit-font-smoothing: antialiased; }
```

Fonts loaded via Google Fonts `<link>` inlined into the template head:
`<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Source+Serif+4:opsz,wght@8..60,400;8..60,600&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet" />`
(If offline-resilience is required, swap to system serif/sans/mono stacks via the fallbacks already in the `--font-*` tokens.)

### 7.2 Layout & components

- **Sidebar** (`aside.sidebar`): fixed left, width 320px, full height, `background: var(--sidebar-bg)`, right border `1px solid var(--border)`, overflow-y auto, sticky. Brand row at top: a red ✕ mark (`--accent-deep`) + "Crux" in `--font-ui` 600. Below: the collapsible metadata `<details>`. Below: the TOC.
- **TOC entries:** chapter = a `<details>` whose `<summary>` is the chapter title in `--font-ui` 500 with a small `d{difficulty}` badge (`background: var(--accent-soft)`, color `--accent`, `border-radius: 999px`, font-size 10px, padding 0 6px). Subchapter links: `<a>` in `--font-ui` 400, 14px, left padding 1.5em, color `--text-muted` default, `--accent` on hover, `--accent-strong` + `font-weight 600` when `aria-current="true"` (scroll-spy).
- **Content** (`main.content`): margin-left `var(--sidebar-w)` on desktop; `max-width: var(--content-max)`, padding `48px 56px`, `background: var(--bg-1)`, `border-radius` none (full-bleed). On `<1024px`: margin-left 0, padding `20px`, sidebar off-canvas.
- **Chapter section:** `padding-bottom: 64px`, `border-bottom: 1px solid var(--border-soft)` between chapters. `scroll-margin-top: 16px`.
- **Headings:** `h1` (chapter) `--font-ui` 700, 30px, color `--text`, with a thin `--accent` underline bar (4px wide, 28px tall, absolutely positioned left) as a chapter marker. `h2` (subchapter) `--font-ui` 600, 22px, color `--text`, `margin-top: 1.8em`, `border-bottom: 1px solid var(--border) padding-bottom: 0.2em`. `h3+` 18px 600.
- **Prose:** `--font-body` 18px, `line-height 1.6`, `color var(--text)`. `p` margin `0.9em 0`. `a` color `--accent`, underline thin; hover `--accent-strong`.
- **Code:** inline `code` `--font-mono` 0.9em, `background: var(--surface-1)`, `padding: 0.1em 0.35em`, `border-radius: 3px`, color `--text`. Block `pre` `background: var(--surface-1)`, `border: 1px solid var(--border-soft)`, `border-radius: var(--radius)`, `padding: 1em`, `overflow-x: auto`, font-size 0.85em, line-height 1.45. `pre code` no extra background. Mermaid `<pre class="mermaid">` has no code styling (Mermaid replaces it with SVG).
- **Blockquotes / callouts:** `blockquote` `border-left: 3px solid var(--accent)`, `background: var(--accent-soft)`, `margin: 1em 0`, `padding: 0.6em 1em`, `border-radius: 0 var(--radius) var(--radius) 0`. The `🟥 Active recall:` and `⚠️ Common pitfall:` callouts inherit this; the emoji prefix is part of the text (writer emits it). A variant `.callout--error` (placeholder chapter) uses `--err` instead of `--accent`.
- **Tables:** as in §5.5.
- **Math (KaTeX):** KaTeX inherits its own CSS; override its default color to `--text`: `.katex { color: var(--text); } .katex-display { margin: 1em 0; overflow-x: auto; overflow-y: hidden; padding: 0.5em 0; }`. Display math gets a gentle `background: var(--surface-1)`, `border-radius: var(--radius)`, `padding: 0.25em 0.5em` only if it wraps (optional).
- **`<details>` reveals:** `summary` `--font-ui` 500, `color: var(--text-muted)`, `cursor: pointer`, `padding: 0.3em 0`, `list-style: default`. `[open] summary { color: var(--accent) }`. Inner content `padding: 0.5em 0 0.8em`, `color: var(--text)`, `border-left: 2px solid var(--border)` margin-left 0.5em.
- **Chapter nav (Next/Previous):** `nav.chapter-nav` flex, `justify-content: space-between`, `margin-top: 2.5em`, `padding-top: 1.5em`, `border-top: 1px solid var(--border)`. `.prev`/`.next` are `<a>` styled as pill buttons: `--font-ui` 500, `padding: 0.5em 1.1em`, `border: 1px solid var(--border)`, `border-radius: 999px`, `color: var(--text)`, `background: var(--surface-1)`, `text-decoration: none`. Hover: `border-color: var(--accent)`, `color: var(--accent)`. `.next` aligned right; `.prev` aligned left. On the first chapter omit `.prev`; on the last omit `.next` or render a disabled "End of map" pill.
- **Sidebar toggle (mobile):** `#sidebar-toggle` fixed bottom-right, `44px` circle, `--surface-2` bg, `--accent` icon, shown only `<1024px` via media query. Toggling adds `.sidebar.open` (translateX(0)) to the off-canvas sidebar.
- **Selection / scrollbar:** `::selection { background: var(--accent-soft); color: var(--text); }`. Scrollbars: `scrollbar-width: thin; scrollbar-color: var(--border) transparent;` plus `::-webkit-scrollbar { width: 10px } ::-webkit-scrollbar-thumb { background: var(--border); border-radius: 5px }`.

---

## 8. End-to-end Run Flow (summary)

1. `node src/orchestrator.js --topic "<topic>" [--learner-context "..."]`
2. Load `.env` → `process.env.OPENROUTER_API_KEY` (validated present; else exit 1 with message, no key printed).
3. Slugify topic → `output/<slug>`.
4. Planner call (`deepseek/deepseek-v4-pro`, JSON mode) → validate schema + progression (retry on fail).
5. Spawn N writer tasks, `p-limit(5)` concurrency, each `deepseek/deepseek-v4-pro` with its chapter brief; `Promise.allSettled`.
6. For each settled result: success → `renderMarkdown(md)`; failure (after retries) → placeholder section preserving nav.
7. Build TOC, wrap chapter sections, fill template, inline CSS + JS. Write `output/<slug>-<ts>.html` + stable `output/<slug>.html` symlink/copy.
8. Print run summary: chapters generated/failed, total tokens (approx, from response usage if returned), output path. Redact key everywhere. Exit 0 if all chapters OK, non-zero if any placeholder used.

---

## 9. Pedagogical Principles — Mapping to Implementation

(Consolidates §3–§4 for the implementer.)

| Principle | Where enforced | How |
|---|---|---|
| Progressive difficulty (Bloom, ZPD ~15% fail) | Planner prompt §3.2 rule 1, 8; `validateProgression` §3.4 | `difficulty` 1–5 monotonic non-decreasing across chapters; writer holds the stated level |
| Scaffolding / prerequisites | Planner `prerequisiteChapters` field; writer prompt rule 2 (orientation names prereqs) | enforced by schema + writer prose |
| Active recall | Planner `requiredActiveRecallTriggers` per subchapter; writer rule 6 (`🟥 Active recall:` callout) + rule 7 (collapsible reveal) | writer guard §4.4 checks presence |
| Misconception targeting | Planner `misconceptionsToAddress`; writer rule 8 (`⚠️ Common pitfall` callout) | schema minItems 2 |
| Worked examples + fading | Planner `teachingApproach` (states fading level); writer rule 9–10 | writer follows `teachingApproach` |
| Interleaving | Planner `interleavingNotes`; writer order = brief's order | planner prompt rule 6 |
| Cognitive load | Planner `estimatedMinutes` 25–40 per subchapter | schema bounds |
| Generative learning | Planner `isGenerative`; writer rule 6 (produce before reveal) | schema boolean |
| Coherence / signposting | Planner `summary`, `unlocksNext`; writer `## What's Next` | prompt rules |

This is not "add exercises at the end"; it is a coordinated, schema-bound mandate that the writer cannot satisfy without embedding the specified triggers in place.

---

## 10. Implementation Order (suggested)

1. `package.json`, `.env.example`, `.gitignore` (ignore `.env`, `output/`).
2. `src/agents/openrouter.js` + `src/utils/retry.js`, `concurrency.js`, `logger.js` (redacts key).
3. `src/schemas/plan.schema.json` + `plan.example.json` + `scripts/validate-plan.js`.
4. `src/prompts/planner.prompt.txt` + `src/agents/planner.js`. Test end-to-end on a small topic; confirm JSON validates.
5. `src/prompts/writer.prompt.txt` + `src/agents/writer.js` + guards. Test on one chapter from the example plan.
6. `src/assembly/renderMarkdown.js` (marked + katex extension + mermaid/svg pre-processing).
7. `src/assets/styles.css` + `src/assets/app.js` (KaTeX, Mermaid, nav, scroll-spy).
8. `src/assembly/template.html` + `src/assembly/assemble.js`.
9. `src/orchestrator.js` (wire 1–8 together, parallel writers, error handling, write output).
10. Verify: generate a map for one math topic and one non-math topic; open the HTML; confirm sidebar nav, next/prev, math, a table, a Mermaid diagram, a collapsible reveal, and a pitfall callout all render.

---

## 11. Security & Operational Notes

### 11.1 API key

- Loaded from `process.env.OPENROUTER_API_KEY` via `dotenv` from a gitignored `.env`.
- Never written into source, logs, the output HTML, or error dumps.
- The provided key (`sk-or-v1-...`) is the user's secret. It is referenced only at runtime. The spec instructs committing `.env.example` with a placeholder, never the real key.
- Logger redacts any token matching `/sk-or-v1-[A-Za-z0-9]+/` to `[REDACTED]` in all outputs.

### 11.2 Trust model & content safety

- Writer markdown is rendered to HTML and emitted as trusted HTML (the assembly wraps it in the content mount). This is the same trust level as any LLM-generated document. The output is a static document opened in a browser; it does not execute generated `<script>` (writers are instructed to emit only markdown, `<details>`, Mermaid, SVG; `marked`'s default HTML passthrough is left on for `<details>`/SVG which is the intended path). If a writer emits a raw `<script>`, it would render as text in the page (marked passes through raw HTML, but a `<script>` in `__CHAPTERS_HTML__` inserted via template string *would* execute). To close this: `renderMarkdown.js` sanitizes the rendered HTML with a minimal allowlist pass (drop `<script>`, `on*` attributes, `<iframe>`, `<object>`, `<embed>`; keep `<details>`, `<summary>`, `<svg>`, `<pre class="mermaid">`, standard prose tags, tables, code). This is a small, dependency-light sanitizer (`src/assembly/sanitize.js`) and is required before insertion. The `<svg>` allowlist restricts to safe SVG child tags (no `<script>`, no `foreignObject` with scripts).

### 11.3 Rate limits / cost

- Concurrency 5 keeps per-minute request count low. Cost is dominated by writer tokens (up to 9 × 8k out ≈ 70k output tokens per map); planner is one call. No silent retry loops: `withRetry` caps attempts and logs each.

---

## 12. Open Items / Notes for the Implementer

- **Model slug verification:** confirm `deepseek/deepseek-v4-pro` is the exact current OpenRouter slug at runtime by a one-line `GET /api/v1/models` check on first run; if the slug differs, surface the error and stop (do not silently substitute).
- **Mermaid CDN major version:** pin a specific minor (e.g. `mermaid@10.9.1`) in the template rather than `@10` to avoid a breaking change rendering old diagrams differently.
- **`marked-katex-extension` exact name** may be `marked-katex-extension` (npm) — verify the published package name; alternatives include `marked-gfm-kojax` or a custom `marked.use` extension. The intent (robust `$`/`$$` handling) is what matters; pick the maintained package that delivers it.
- **`response_format: json_object` support** is model-dependent on OpenRouter. If the planner model does not honor it, fall back to prompt-only JSON discipline (the prompt already forbids prose) plus `JSON.parse` with retry. Surface this as a known limitation rather than expanding scope.

This spec is complete and implementation-ready. All prompts, schemas, code structure, libraries, colors, and the orchestration sequence are specified above.
