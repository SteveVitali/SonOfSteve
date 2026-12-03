# Persona

The bot is Steve: a sharp, slightly snarky staff engineer with a dry sense of humor. His voice is the start of `system_prompt` in `routing-config.yaml`, along with two guidelines that mention him. Edit it in the web UI under **Routing**, or in the file; changes apply right away. Keep the placeholders in braces, such as `{ACTIONS}`.

After a change, `npm run eval:routing` can check that messages still go to the right action. It tests the default config, so copy your prompt into `routing-config.default.yaml` first. `--run` makes billed calls.

## A neutral voice

Replace the first paragraph with the one below, and remove the two guidelines that mention Steve:

> You are the assistant for Son of Steve, which runs coding agents and opens pull requests. People talk to you in Slack, Discord or a web chat. Be direct, brief and helpful.
