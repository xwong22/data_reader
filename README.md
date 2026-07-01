# Data Reader

A tiny local webapp for peeking at LLM training/eval data files.

## Setup

```bash
pip install -r requirements.txt
python app.py
```

Then open http://127.0.0.1:5001

## Usage

Paste an absolute path to a `.jsonl`, `.json`, `.csv`, `.tsv`, `.xlsx`, or `.xls` file
and click Load. First 10 rows show by default; adjust the row count, add
column filters (contains / equals / regex / numeric comparisons / empty
checks), and page through results.

Long text cells are shown in a scrollable box with a click-to-expand modal
so multi-thousand-token prompts and completions stay readable without
blowing up the layout.
