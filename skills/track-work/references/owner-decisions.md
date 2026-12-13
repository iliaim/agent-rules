# Owner decisions

> **Chat answers.** An answer the owner gives in
> chat to an agent's question binds on receipt: the agent acts, then records it where the **One home** bullet under
> [Record an answer](#record-an-answer) says.
> Where this guide says to record an answer before acting on it, or that work resumes only from the recorded answer,
> this note replaces that for chat answers. `Decide:` issues still carry questions asked while the owner is away.

GitHub `Decide:` issues are the only record of owner questions and answers. A repository may name an ADR
or `AGENTS.md` section that adopts this route; follow it when present. Any agent, in any harness, follows this.
The global `ask-smart-questions` skill owns how a question is worded; [track-work](../SKILL.md) owns the issue
helper and how to launch it.

## Ask in chat or file an issue

- **Look first, chat or issue.** Check for an existing answer before asking (step 2 under
  [File a question](#file-a-question)).
- **Chat** when the owner is in this session now and the answer only steers this session's own work.
- **`Decide:` issue** for everything else: the owner is away or has not answered by the end of the turn, the
  answer affects other agents, lanes or standing rules, it cannot be undone (deleting, spending, production data,
  secrets), or it needs a visual or a long comparison.
- **Every harness, including Codex app sessions.** Record an owner chat answer about money, logins, keys or accounts
  the same turn, as a closed `Decide:` issue: `new decide` with `--body-file` (fill the template), then `answer`
  (see [Record an answer](#record-an-answer)). For any other chat answer, ask: would another session or worker act
  differently because of it? If yes, file it as a `Decide:` issue and record the answer straight away, so the issue is
  created and closed together.

## File a question

1. **Check who owns the choice.** Check the repository's applicable list of decisions reserved for the owner and any
   explicit reservation for this choice. For an unreserved choice, research the relevant requirements, evidence, and
   repository direction. When uncertainty remains, get a fresh independent cold review against that material. If the
   evidence, rules, or review settle the choice, the orchestrator decides and records the rationale without asking the
   owner. Ask the owner only when the choice is reserved or a fresh review cannot settle a material choice. A reviewer's
   recommendation does not override an owner reservation.
2. **Look before asking.** Search closed and open `Decide:` issues, not only `needs:owner`, with synonyms (budget, cap,
   limit, spend). Leave out any `in:title,body` qualifier: it skips comments, and owner answers often sit in comments.
   `gh issue list --state all --limit 100 --search "<topic words>"`. Also search any older decision notes the
   repository keeps (for example with `git grep -n -i "<topic>" -- <notes folder>`); they can name an answer but are
   not the record. Search results do not show comment text, so inspect candidate `Decide:` issues, tracking issues,
   and ADRs when the title does not settle the question. For routine comment discovery, do **not** dump full comment
   bodies (short records can carry machine-private Track Work claim fields); keep raw bodies inside `gh api --jq` and
   project only discovery evidence:

   ```sh
   gh api "repos/<owner>/<repo>/issues/<n>/comments" --paginate --jq '
     .[] | . as $c | ($c.body // "") as $body | {
       id: $c.id,
       created_at: $c.created_at,
       author: ($c.user.login // null),
       author_association: ($c.author_association // null),
       url: $c.html_url,
       kind: (
         if ($body | test("^\\s*(?:ANSWER(?:\\s*\\([^)]*\\))?:|Owner answer,\\s*said in\\b)")) then "owner-answer"
         elif ($body | test("^Log · (?:claimed|renewed|handoff)(?:[: (]|$)")) then "claim"
         elif ($body | test("^Log · (?:finding|verified|blocked)(?:[: (]|$)")) then "log"
         else "comment"
         end
       )
     }'
   ```

   A projected hit is discovery only and never establishes an answer on its own. Before reusing a discovered answer,
   verify the exact canonical issue and comment (`gh api "repos/<owner>/<repo>/issues/comments/<comment_id>"`), confirm
   verified owner authority (ordinary or unrelated comments never count as an owner answer), and check the recorded
   interpretation (`Answer:` / `Read as:`). Explicit custody (`lease`, `claims`, `handoff`) and `answer` commands keep
   their existing routes. An existing answer is reused, never re-asked. If it is partly answered, ask only the missing
   part and quote the earlier answer. Add to a matching open issue rather than asking twice.
3. Run `new decide "<the one choice>"`, and fill the template so it can be read cold. One outcome per issue. Title it
   by topic and put the search keywords (synonyms included) on the template's `Search words:` line in the Background;
   `new` then also searches open and closed issues, bodies and comments, for them and prints what it finds as advice. Mark the waiting work `--blocked-by` it.
4. **Ask the whole chain once.** When an outcome needs several owner steps (approval, budget, account, key, visual),
   ask all of them in the first question, chat or issue, so the owner answers once. In an issue, list them as
   numbered parts of that issue. Do not split them across later sessions.
5. Agents post as the owner's GitHub account, so GitHub sends the owner no notification. In an interactive session,
   tell the owner the question was filed and link it.
6. With more than about seven questions open, merge or defer one before adding another.
7. **Visuals, only when the choice is visual.** Link a preview URL for UI or code changes. For a comparison, link a
   screenshot or a small throwaway HTML page: a private Claude Artifact when a Claude session asks, otherwise a file
   committed to the question's branch. Put the link in the issue body. Do not rely on an image showing inline, and
   keep the text complete without it.

## Go through open decisions with the owner

When the owner asks to go through their open decisions:

1. List them with
   `gh issue list --label needs:owner --state open --json number,title,body,createdAt,assignees`.
2. Put the one blocking the most work first: the most linked issues under **Blocked until answered**, then the oldest.
3. Present one at a time, readable cold, with the recommendation. Answer follow-up questions by checking the code,
   data or issue history. Do not answer from memory.
4. Record each answer as it is given (next section), then move on.

## Record an answer

Whoever hears a non-chat answer records it before acting on it. A chat answer is the one exception, in the note above:
the agent acts, then records it in the same turn:

```text
answer <n> --said "<the owner's exact words>" --read-as "<what it decides>" --from "<where it was said>"
answer <n> --source <link to the owner's own comment on the issue> --read-as "<what it decides>"
```

The command posts the owner's words, points the issue's `Answer:` line at them, removes `needs:owner` and closes the
issue through the normal checks.

- **Secrets never go in `--said`.** If the owner's words include a key, token or password, quote them with the value
  removed (for example `[key pasted in chat, value not recorded]`). A secret never belongs in an issue.
- **Several answers in one line** ("1 yes, 2 B, 3 your call"): record each issue with only its own part.
- **"Your call" or "whatever you think"** delegates the choice. Record the delegation, then the choice and reason in
  `--read-as`.
- **A later owner answer replaces an earlier one.** Reopen the issue if work still depends on it, then record again.
- **The answer changes a standing rule:** also update the ADR or doc that owns the rule.
- **One home.** The record of an owner answer that another session might need is a closed `Decide:` issue (see
  [Ask in chat or file an issue](#ask-in-chat-or-file-an-issue)), and the PR or issue the answer affects links to it.
  That covers decisions and owner-held setup facts such as "has an account" or "key is in
  credential `<name>`" (the name only, never the value). Epic comments, PR bodies and daily notes link to it; they
  are not the record, and no daily decisions note is written. An epic links its decisions rather than copying them.
  This guide extends the decision log to facts another session needs.

## Resume waiting work

Work blocked on a question resumes only from an answer recorded on its issue. An answer heard only in chat is not yet
an answer for anyone else. Before resuming, re-read the issue. Any agent that finds an owner comment on an open
`needs:owner` issue records it with `answer --source` and acts on it, even if another session asked the question.
