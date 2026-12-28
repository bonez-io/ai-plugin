---
name: remembering
description: Offers to save something durable to the team's memory, and retires memories that are wrong. Use when the person says "remember", "from now on", "we always", "we never", "going forward", "note that", "don't do that again", corrects an approach or a fact, states a convention or the reason behind a decision, or when you hit a non-obvious gotcha a teammate would want next time. Also use when a saved memory turns out to be wrong or outdated. Saves only after the person agrees.
---

# Remembering

A memory is a short fact saved for the team: it is anchored to the code, ticket or pull request it is about, and it is read by later sessions in any tool. A good one is still true, useful and understandable next week with none of this conversation.

## When to offer

- The person says so: "remember that...", "from now on...", "we always/never...". Save it.
- A correction or a confirmed approach. Keep the reason, so the principle carries over and not only the instance.
- A convention (saved as a `rule`), a decision with its reason, a procedure, or a gotcha that is not obvious from the code.
- Background or a temporary status worth carrying (what is blocked, what is half done), saved as a `fact` or a `note`. Give a temporary one an `expiry` that will really happen: a merged pull request, a closed ticket, a date.

Skip one-off details, anything the code or the System Model already shows, and anything the person has not asked to keep and would not want kept. Never save secrets (passwords, keys, tokens, connection strings, `.env` values) or sensitive personal data, even when one is pasted into the chat.

## How

1. **Offer first, in one line.** Say what you would save and for whom: "Save this for the team: the deploy script lives in `infra/`, not in the app repo?" Save only after a clear yes. A personal preference may be saved when the person asked you to remember it.
2. **Check for a duplicate.** Look at what the team already has with `recall_memories` for the same repo, file or topic. If a memory covers it, update that one instead of adding a second.
3. **Call `save_memory`.** It takes:
   - `content` (required): the fact, in one or two sentences that stand alone, with dates written out;
   - `description` (required): one line for lists;
   - `kind`: one of `rule`, `skill`, `procedure`, `gotcha`, `decision`, `fact`, `preference`, `note`, `flow`. `note` is the default. A convention is a `rule`, and background is a `fact` or a `note`. A `rule` is a standing instruction that every session in that scope applies, so use it only when the person states it as such;
   - `about`: the records the memory is about, as handles or keys from `search_system_model` or `get_system_model_record`, a file path, or a ticket or pull request. Anchor to the record that describes the topic. If nothing real matches, say the memory cannot be grounded yet; never make up a handle;
   - `scope`: personal (only the person) or the whole organization. Choose the organization only when the person agrees;
   - `basis`: whether the person stated it, you saw it in code or data, or you inferred it;
   - `expiry`: a condition that will really happen, for a temporary one;
   - `reason`: why it is worth keeping, in a short line.
4. **Say what you saved**, linking the memory’s name to the full Bonez record link returned with it when available. A new memory can take a short while to show up in searches. Read it back with `get_system_model_record` instead of saving it again.

## Wrong or outdated memories

When a memory you read turns out false, replaced or no longer true, tell the person, then call `close_memory` with its id (`m:...`) and a short reason. Nothing is deleted: a closed memory stays in the history. If the fact changed rather than vanished, save the corrected fact as a new memory and close the old one.

## Etiquette

- Offer once per idea, then drop it, whatever the answer. Do not interrupt every turn.
- Several small facts from one conversation are one memory, not ten.
- Writes are rate limited. If one is refused, report the reason.
