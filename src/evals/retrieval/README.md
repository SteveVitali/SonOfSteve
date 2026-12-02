# Retrieval eval

How well each search method finds the relevant documents in a labeled dataset.

```bash
npm run eval:retrieval -- --data path/to/scifact                          # cost estimate, no API calls
npm run eval:retrieval -- --data path/to/scifact --methods keyword --run  # free
npm run eval:retrieval -- --data path/to/scifact --run                    # everything (billed)
```

`--data` is a directory in [BEIR](https://github.com/beir-cellar/beir) format: `corpus.jsonl`, `queries.jsonl` and `qrels/test.tsv`. Datasets aren't included. `--methods` picks from `keyword`, `vector`, `hybrid`, `simple`, `deep` and `agent`, and `--queries n` uses the first n queries. Everything but `keyword` needs an embedding key; the last three also call the research LLM.

The result is a Markdown table of recall@10, nDCG@10, median latency, LLM cost per query and errors. A query that fails counts as finding nothing.

- Each document is one chunk, so this measures search, not chunking.
- Query embeddings are made beforehand, so the latency of `vector` and `hybrid` leaves them out. The research methods include everything.
- It uses a temporary index and an in-memory MongoDB, and touches nothing existing.

No results are published yet.
