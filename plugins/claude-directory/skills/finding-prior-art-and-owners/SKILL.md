---
name: finding-prior-art-and-owners
description: Answers questions from the company's records in the Bonez System Model. Use when asked about internal policies, procedures, decisions or facts ("what is our policy", "how does X work", "what was decided", "how many", "list all"), earlier work ("why was this built", "has anyone done this before", "have we hit this error", "what changed"), ownership ("who owns", "who wrote", "who should review") or impact ("what depends on this", "who calls this", "what breaks if"). Also use when weighing a design the team may have tried or rejected.
---

# Finding prior art and owners

The System Model is Bonez's connected record of the organization's code, tickets, pull requests, docs, people and what agents learned, with the links between them. These tools search it, read a record, and traverse its links.

## Workflow

1. **Search** with `search_system_model` using the question's own words. Leave record types open until you know the schema. Batch independent searches in parallel, then do the same for independent `get_system_model_record` calls.
2. **Read** each relevant primary record directly. A matching snippet is a lead. Read through the relevant sections and thread replies, following linked decisions and attached memories until each part of the question is covered or you can name the gap. Check validity dates. Set `include_revisions` to `true` only when asked how a memory or policy changed over time. A memory attached to code is marked when the code has since changed.
3. **Learn the shape** with `get_system_model_schema` when you need a record type, field, link type or stored query name. With no argument it gives the overview; give it a type, a word to find, or a guide such as `queries` for details. Names are data, not convention, so read them from here and never guess.
4. **Traverse** with `query_system_model` for relationships: a stored query by name, or a read-only BGQ query. Start from a seed you have already resolved (a symbol path, a ticket key). BGQ notes: link verbs are lowerCamelCase; annotate both ends of a multi-hop; `not { $bound edge $_ }` negates; `limit` takes a literal. Memories cannot be queried, only searched and read.

## Answering from company records

- **Direct answer.** Name the subject and what identifies it, even for a short lookup. Connect each requested fact to that subject explicitly. Use the records' exact names, identifiers, statuses, field names, headers, events and key phrases. Never substitute a guessed equivalent for a literal label.
- **Counts, lists, departments and areas.** Read the full workspace or organization overview (`workspace:overview`) when available, including every space. Use structured queries and check all relevant channels and record types: docs, tickets, pull requests, emails, chats and meeting notes. Test every candidate against the same criteria, including qualifiers in parentheses. Don't add unstated restrictions. Give the deduplicated total and breakdown, list every match when asked, and explain borderline cases separately. Label incomplete coverage.
- **Policies, procedures and decisions.** Check the governing document before relying on an example. Distinguish current requirements from optional steps, proposals and superseded rules. For each case, give the trigger, action, exceptions and escalation path, including who is responsible and when. Quote approved wording in full when requested.
- **Final check.** Compare the answer with each part of the question and its supporting passages. Include the relevant dates, participants, exact amounts, units, thresholds and caveats now. Keep the answer self-contained and within scope. If the records conflict or leave a gap, say exactly what remains unresolved.

## Earlier work, owners and impact

- **Who owns or knows this.** Look for how people are modelled with `get_system_model_schema` (find `person`, `author`, `reviewer`), then traverse from the artifact to its authors and reviewers, and read the person's record before naming them. Weigh who reviews and merges over who committed last. Leave bots out. Two similar identities may be one unlinked person. Say how strong and how recent the evidence is.
- **Why was this built, or has it been done.** Search the topic, the error text and the ticket vocabulary; open the hits and their memories. Check the validity date before calling something current.
- **What changed.** Read the record's history, or a stored query for recent changes. Do not read the history as code authorship.
- **What depends on this.** Resolve the exact symbol first: same repository, same file, same name. Then use the stored caller, importer and test queries from the schema. Say which depth you measured ("12 direct callers, about 300 within two hops"). No indexed tests means untested, not safe. Call links are candidates: dynamic dispatch and generated code can be missing, and an empty list is not proof of dead code. The index holds the pushed state of the code, not an unpushed working tree.

## Reading results honestly

- An empty or partial result means these words matched nothing, not that nothing exists. Vary the phrasing once, then report coverage: "nothing indexed under these terms".
- A tool error is not an empty answer; report its code.
- Cite only primary records that directly support a claim. Link each name to the full Bonez record link returned with it. Use handles only as tool inputs. If no link is available, use the name alone. Omit search leads and background checks. When asked for document IDs, end with those same sources' exact keys in backticks, once each. For a person give the name and, when available, the ticket or pull request link.

## Related

- Memories about the task or a file: `recalling-team-context`.
- Saving what you learn: `remembering`.
