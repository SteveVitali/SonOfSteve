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

## Results

[SciFact](https://github.com/beir-cellar/beir) (5,183 abstracts), the first 100 test queries, 2026-12-02. Embeddings `text-embedding-3-small`, research LLM `gpt-4.1-mini`:

| Method  | Recall@10 | nDCG@10 | Median latency | LLM cost per query |
| ------- | --------- | ------- | -------------- | ------------------ |
| keyword | 0.884     | 0.740   | 4 ms           |                    |
| vector  | 0.857     | 0.750   | 6 ms           |                    |
| hybrid  | 0.912     | 0.803   | 11 ms          |                    |
| simple  | 0.802     | 0.765   | 9.8 s          | $0.0014            |
| deep    | 0.865     | 0.771   | 22.5 s         | $0.0043            |
| agent   | 0.892     | 0.760   | 10.9 s         | $0.0045            |

On all 300 queries: keyword 0.686, vector 0.724 and hybrid 0.746 nDCG@10. The published BM25 figure for SciFact is 0.665.

What this shows:

- **Hybrid search ranks best here**, in milliseconds and with no LLM. Chat context already uses it.
- **The research strategies don't beat it on this dataset.** SciFact queries are single claims, so this doesn't settle whether they help on questions that need several steps.
- **Deep often hits its 30-second budget** and returns what it has so far. Its relevance grading sometimes rejects every chunk it found.

One dataset and 100 queries, so differences of a few hundredths may be noise. To reproduce:

```bash
npm run eval:retrieval -- --data path/to/scifact --queries 100 --run
```
