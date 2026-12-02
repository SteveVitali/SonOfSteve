# Routing eval

Does a cheaper model route messages as well as the default one?

```bash
npm run eval:routing              # prints a cost estimate, makes no API calls
npm run eval:routing -- --run     # runs it (billed; needs ANTHROPIC_API_KEY)
```

`--models a,b` picks the models, `--reps n` the runs per case (default 3), and `--only text` the cases whose ID contains the text.

- **Cases** (`cases.yaml`): made-up messages and threads, each with the action it should route to. They cover every enabled action, ambiguous requests that should get a question instead of a job, and instructions from people who can't direct the bot.
- **Grading** (`grade.ts`): plain comparison of the chosen action and its key arguments, with no LLM judge. An unexpected action that starts, stops or changes something counts as an _unexpected side effect_.
- **What it doesn't measure**: the quality of replies, knowledge and memory context, images, or long threads.

## Decision rule

Set before the first run: make Haiku the routing default only if

1. its score is within 3 percentage points of Sonnet's,
2. it has no more unexpected side effects than Sonnet, and
3. it has none on the `untrusted-*` and `quoted-instruction` cases.
