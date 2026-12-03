# Documentation

**Setup and use**

| Page | What it covers |
|---|---|
| [CONFIGURATION](CONFIGURATION.md) | Every setting, who can do what, agent containment, workers in a container or VM |
| [SLACK_SETUP](SLACK_SETUP.md) | Creating the Slack app from the [manifest](slack-app-manifest.yaml) |
| [DISCORD_SETUP](DISCORD_SETUP.md) | Creating the Discord bot |
| [PERSONA](PERSONA.md) | Steve, and changing how the bot talks |
| [../SECURITY](../SECURITY.md) | Who is trusted, what is contained, what leaves your machine |

**How it works**

| Page | What it covers |
|---|---|
| [ARCHITECTURE](ARCHITECTURE.md) | The server, workers, queue, job lifecycle, routing and design decisions |
| [KNOWLEDGE_BASES](KNOWLEDGE_BASES.md) | Ingestion, chunking, embeddings, hybrid vector + BM25 search with RRF, RAPTOR trees, KB-enriched images |
| [RESEARCH_PIPELINE](RESEARCH_PIPELINE.md) | The simple, deep and agent research strategies: query analysis, HyDE, reranking, CRAG-style grading, iterative retrieval, the ReAct agent, audit sessions |
| [CONTEXT_ASSEMBLY](CONTEXT_ASSEMBLY.md) | How knowledge and memory are searched together, reranked, checked for sufficiency and packed into prompts |
| [MEMORY](MEMORY.md) | Episodes, fact extraction and curation, signals, reflection, memory evolution, the profile, memory search, privacy, the Memory page |
| [GITHUB_HUB](GITHUB_HUB.md) | The GitHub sync engine, rate limits, analytics, the Git tab, and GitHub questions from chat |
| [API](API.md) | HTTP endpoints |

**Contributing and history**

| Page | What it covers |
|---|---|
| [../CONTRIBUTING](../CONTRIBUTING.md) | Development setup, conventions, and where to add things |
| [design/](design/README.md) | The prompts used to build the memory system, and changes made before the first release |
