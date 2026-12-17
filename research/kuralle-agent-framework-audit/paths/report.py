"""Summarize the measured samples. The HTML file is self-contained."""
import csv
import gzip
import json
import math
import statistics as stats
from collections import defaultdict
from pathlib import Path

base = Path(__file__).resolve().parent
data = base / "data"
sets = {}
summary = []
for mode, n, count in [('live',3,18),('zero',20,90),('paced',20,90),('delayed',20,8)]:
    by_name = defaultdict(list)
    path = data / (mode + '.jsonl')
    stream = path.open() if path.exists() else gzip.open(str(path)+'.gz','rt')
    with stream:
        for line in stream:
            row = json.loads(line)
            assert not row.get('failed') and not row['errors'], row
            assert row['ms'] >= (row['first'] or 0)
            assert all(p.get('status',200) == 200 for p in row['requests'])
            by_name[row['name']].append(row)
    assert len(by_name)==count
    print(mode, sum(map(len,by_name.values())), 'samples')
    sets[mode]=by_name
    for name,rows in sorted(by_name.items()):
        assert sorted(r['sample'] for r in rows)==list(range(n))
        def med(key):
            vals = [r[key] for r in rows if r.get(key) is not None]
            return round(stats.median(vals),3) if vals else None
        durations=sorted(r['ms'] for r in rows)
        issues=sorted({i for r in rows for i in r['issues']})
        summary.append(dict(mode=mode,case=name,n=n,first_ms=med('first'),turn_ms=med('ms'),
          p95_ms=durations[math.ceil(.95*n)-1] if n>=20 else None,min_ms=durations[0],max_ms=durations[-1],
          requests_before_close=med('calls'),requests_total=stats.median(len(r['requests']) for r in rows),
          runtime_model_events=med('models'),control_events=med('controls'),host_checks=med('host'),
          session_get=med('reads'),session_save=med('writes'),sqlite_statements=med('sqlQueries'),
          store_sum_ms=med('storeMs'),issues=' / '.join(issues)))
with (base/'summary.csv').open('w',newline='') as out:
    writer=csv.DictWriter(out,fieldnames=summary[0].keys(),lineterminator='\n')
    writer.writeheader()
    writer.writerows(summary)
# The five-turn demo records event order, without timestamps for individual events.
cafe = defaultdict(list)
with (data / "cafe.jsonl").open() as stream:
    for line in stream:
        row = json.loads(line)
        assert len(row["requests"]) == row["calls"]
        assert all(req["status"] == 200 for req in row["requests"])
        cafe[row["variant"], row["sample"]].append(row)
assert len(cafe) == 9
labels = {"cafe": "Baseline", "probe": "Partial prompt", "single": "One step"}
turns = defaultdict(list)
for variant, label in labels.items():
    totals = []
    for sample in range(1, 4):
        rows = cafe[variant, sample]
        assert [r["turn"] for r in rows] == list(range(1, 6))
        totals.append(sum(r["ms"] for r in rows))
        for row in rows:
            turns[f"{row['turn']} · {label}"].append(dict(row, first=row["first_ms"], issues=[]))
    print(label, "session totals in ms", totals, "median", stats.median(totals))
sets["cafe"] = turns

paired = data / 'paired.jsonl.gz'
if paired.exists():
    with gzip.open(paired, 'rt') as stream:
        for line in stream:
            row = json.loads(line)
            assert not row['issues'] and not row['errors'], row
            group = sets.setdefault('paired-' + row['mode'], defaultdict(list))
            group[row['name'] + ' · ' + row['revision']].append(row)
    for mode in ('paired-delayed', 'paired-paced'):
        assert len(sets[mode]) == 10
        for name, rows in sets[mode].items():
            assert [r['sample'] for r in rows] == list(range(20))
            case, revision = name.split(' · ')
            assert revision in ('before', 'after')
            assert case + ' · before' in sets[mode] and case + ' · after' in sets[mode]

# Store samples only once in the standalone viewer. Escape '<' for inline script safety.
payload = json.dumps(sets, separators=(',',':')).replace('<',r'\u003c')
template = (base / "viewer.html").read_text()
marker = "/*SAMPLES*/ {}"
assert template.count(marker) == 1
if not paired.exists():
    template = '\n'.join(line for line in template.splitlines() if '<option value="paired-' not in line)
html = template.replace(marker, payload)
output = base.parents[2] / "runs" / "agent-paths" / "traces.html"
output.parent.mkdir(exist_ok=True, parents=True)
output.write_text(html)
print(output)
