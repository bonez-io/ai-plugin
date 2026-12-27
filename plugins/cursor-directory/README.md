# Bonez for Grok Build

The System Model is your organization's connected model of its code, tickets, people, services, agents and what they learned. Bonez keeps it, and this plugin connects Grok Build to it.

## What it adds

- **Search**: one query across code, docs, tickets, PRs, conversations and people, with the records behind each answer.
- **Prior art and owners**: who owns a piece of code, why it was built, whether it was done before, and what depends on it.
- **Memories and rules**: durable facts your team saved, such as conventions and decisions, recalled for the work in front of you. Saving one is a write, so Grok Build's own tool-approval prompt applies.
- **Loops**: recurring work your team runs through Bonez, listed and managed from the conversation.

## Sign in

Reload the window, then open **Customize > MCPs > bonez > Authenticate** and use your Bonez account. The plugin stores no key and runs no local code. It only talks to the Bonez server at https://gateway.bonez.io/mcp, sending a header with the plugin name and version.

## Try it

- "Search Bonez for how we handle webhook retries."
- "Who owns the billing service, and why was it built?"
- "Which team rules apply to this pull request? Review it against them."

## Links

- Bonez: https://bonez.io
- Documentation: https://bonez.io/plugin/
- Source: https://github.com/bonez-io/ai-plugin
- Privacy policy: https://bonez.io/privacy
- Support: https://bonez.io/support/ or support@bonez.io

Customers who run their own Bonez server install from their server's install page instead of this plugin.
