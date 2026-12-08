---
name: finding-prior-art-and-owners
description: Searches the team's System Model for earlier work, owners and relationships. Use when asked "who owns", "who wrote", "who should review", "why was this built", "has anyone done this before", "have we hit this error", "what changed", "what depends on this", "who calls this", "what breaks if", or when weighing a design a teammate may have already tried or rejected, or the reach of a change to a shared function, type or file. Covers code, tickets, pull requests, docs, people and the links between them.
---

# Finding prior art and owners

The System Model is Bonez's connected record of the organization's code, tickets, pull requests, docs, people and what agents learned, with the links between them. These tools search it, read a record, and traverse its links.

## Workflow

1. **Search** with `search_system_model`, using the question's own words. Leave the record types unset until you have seen the schema's names. Each hit has a handle and the number of memories attached to it. Search finds records, not memories: a memory is reached through the record it is attached to.
2. **Read** the top two or three hits with `get_system_model_record` before quoting anything. For a memory, `include_revisions` adds how its wording changed over time. The record has its properties, validity dates, neighbours and attached memories. A snippet and the record can disagree: the record wins. A memory attached to code is marked when the code has since changed.
3. **Learn the shape** with `get_system_model_schema` when you need a record type, field, link type or stored query name. With no argument it gives the overview; give it a type, a word to find, or a guide such as `queries` for details. Names are data, not convention, so read them from here and never guess.
4. **Traverse** with `query_system_model` for relationships: a stored query by name, or a read-only BGQ query. Start from a seed you have already resolved (a symbol path, a ticket key). BGQ notes: link verbs are lowerCamelCase; annotate both ends of a multi-hop; `not { $bound edge $_ }` negates; `limit` takes a literal. Memories cannot be queried, only searched and read.

## Questions this answers

- **Who owns or knows this.** Look for how people are modelled with `get_system_model_schema` (find `person`, `author`, `reviewer`), then traverse from the artifact to its authors and reviewers, and read the person's record before naming them. Weigh who reviews and merges over who committed last. Leave bots out. Two similar identities may be one unlinked person. Say how strong and how recent the evidence is.
- **Why was this built, or has it been done.** Search the topic, the error text and the ticket vocabulary; open the hits and their memories. Check the validity date before calling something current.
- **What changed.** Read the record's history, or a stored query for recent changes. Do not read the history as code authorship.
- **What depends on this.** Resolve the exact symbol first: same repository, same file, same name. Then use the stored caller, importer and test queries from the schema. Say which depth you measured ("12 direct callers, about 300 within two hops"). No indexed tests means untested, not safe. Call links are candidates: dynamic dispatch and generated code can be missing, and an empty list is not proof of dead code. The index holds the pushed state of the code, not an unpushed working tree.

## Reading results honestly

- An empty or partial result means these words matched nothing, not that nothing exists. Vary the phrasing once, then report coverage: "nothing indexed under these terms".
- A tool error is not an empty answer; report its code.
- Large results are a distribution: report counts and clusters, and open a few representatives.
- Cite what you used as [label](~handle), copying the handle as returned. A handle is tool input, so for a person give the name and, when the record has one, its ticket or pull request link.

## Related

- Memories about the task or a file: `recalling-team-context`.
- Saving what you learn: `remembering`.
