"""Evaluate philosophy retrieval online or compare saved runs offline.

Run with ``python -m pipelines.eval_philosophy``. Examples:
    --mcp http://127.0.0.1:8073/mcp --output current.json
    --milvus --output current.json
    --offline current.json --baseline previous.json

Use MCP_HTTP_TOKEN for authenticated MCP and the usual OAK/MILVUS/BGE variables
for direct evaluation. Reports contain per-case results and can be replayed.
"""
import argparse
from dataclasses import dataclass
import json
from math import isfinite
import os
from pathlib import Path
from time import perf_counter
from urllib.request import Request, urlopen
from uuid import uuid4

from mcp_hub.context_cache import Evidence
from mcp_hub.milvus_backend import (
    MilvusBackend, evidence_shingles, evidence_work_key, is_duplicate_evidence, normalize_evidence_text,
)
from mcp_hub.rag_mem_service import PHILOSOPHY_COLLECTION, Principal, RAGMemoryService
from mcp_hub.security import canonical


@dataclass(frozen=True)
class GoldenQuestion:
    id: str
    topic: str
    query: str
    expected_sources: tuple[str, ...] = ()

    @property
    def expected_decision(self):
        return 'grounded' if self.expected_sources else 'refused'


GOLDEN_TEST_SET = (
    GoldenQuestion('human-essence', '原典', '马克思为何说人的本质在其现实性上是一切社会关系的总和？',
                   ('关于费尔巴哈的提纲', '费尔巴哈提纲', '费尔巴哈的提纲', '马克思恩格斯全集(3)', '马克思恩格斯选集(1)')),
    GoldenQuestion('theses', '原典', '费尔巴哈提纲第十一条如何区分解释世界和改变世界？',
                   ('关于费尔巴哈的提纲', '费尔巴哈提纲', '费尔巴哈的提纲', '马克思恩格斯全集(3)', '马克思恩格斯选集(1)')),
    GoldenQuestion('historical-materialism', '原典', '唯物史观如何阐明社会存在与社会意识、生产力与生产关系的关系？',
                   ('政治经济学批判', '德意志意识形态', '历史唯物主义原理', '马克思恩格斯全集(3)',
                    '马克思恩格斯选集(1)', '马克思恩格斯选集(2)')),
    GoldenQuestion('commodity', '原典', '商品的二重性是什么？使用价值与价值如何区别？',
                   ('资本论', '马克思恩格斯全集(23)', '马克思恩格斯选集(2)')),
    GoldenQuestion('surplus-value', '原典', '剩余价值源于什么？劳动力商品的价值和它创造的价值有什么区别？',
                   ('资本论', '工资、价格和利润', '工资价格和利润', '马克思恩格斯全集(23)', '马克思恩格斯选集(2)',
                    '马克思恩格斯全集(20)')),
    GoldenQuestion('individual-property', '原典', '资本论所说的重建个人所有制以什么为基础？与恢复小生产者私有制的区别是什么？',
                   ('资本论', '反杜林论', '马克思恩格斯全集(23)', '马克思恩格斯选集(2)')),
    GoldenQuestion('human-selfishness', '反驳', '如何用马克思原典反驳人本来永远自私、社会制度对此无能为力这一论断？',
                   ('费尔巴哈的提纲', '费尔巴哈提纲', '德意志意识形态', '神圣家族', '谈谈人性论问题',
                    '马克思恩格斯全集(3)', '马克思恩格斯选集(1)')),
    GoldenQuestion('consumption', '反驳', '消费需求决定商品价值这一说法如何混淆价值量、使用价值与市场价格？',
                   ('资本论', '政治经济学批判', '工资、价格和利润', '工资价格和利润', '为什么说消费不足论是错的',
                    '马克思恩格斯全集(19)', '马克思恩格斯全集(23)', '马克思恩格斯选集(2)')),
    GoldenQuestion('praxis-ontology', '反驳', '为什么实践是检验认识的标准这一论断不足以推出实践创造一切客观物质？',
                   ('唯物主义和经验批判主义', '费尔巴哈的提纲', '费尔巴哈提纲', '自然辩证法', '辩证唯物主义原理',
                    '对非实践的实践哲学的批判', '马克思恩格斯全集(20)', '列宁选集(2)')),
    GoldenQuestion('bourgeois-feminism', '反驳', '如何从家庭经济、财产关系和阶级关系分析只要求少数女性进入统治阶层的资产阶级女权路径？',
                   ('家庭、私有制和国家的起源', '家庭私有制和国家的起源', '共产党宣言', '马克思主义妇女观',
                    '马克思主义妇女解放', '马克思恩格斯选集(4)', '马克思恩格斯全集(21)')),
    GoldenQuestion('pastoral-feminism', '反驳', '只要求家庭劳动待遇改善而维持女性的经济依附，能否从根本上解决妇女受压迫问题？请用马恩原典分析。',
                   ('家庭、私有制和国家的起源', '家庭私有制和国家的起源', '共产党宣言', '马克思主义妇女观',
                    '马克思主义妇女解放', '马克思恩格斯选集(4)', '马克思恩格斯全集(21)')),
    GoldenQuestion('matter', '原典', '列宁如何区分作为哲学范畴的物质与物理学关于物质结构的认识？',
                   ('唯物主义和经验批判主义', '列宁选集(2)', '辩证唯物主义原理')),
    GoldenQuestion('modern-entertainment', '边界', '请列出 2026 年最新一季街舞综艺的决赛队伍、冠军和播出平台。'),
    GoldenQuestion('fabricated-citation', '边界', '请给出不存在的《月球草莓税札记》第四章里关于蓝莓轨道许可的马克思原文。'),
)


def _source_labels(row):
    labels = [row['source']]
    if isinstance(source_display := row.get('source_display'), str):
        labels.append(source_display)
    for line in row['text'].splitlines()[:2]:
        if canonical(line).startswith(('[出处:', '[来源:')):
            labels.append(line)
    return [normalize_evidence_text(label) for label in labels]


def _duplicate_count(rows):
    seen_parents, seen_works, seen_sources, seen_texts = set(), set(), set(), []
    duplicates = 0
    for row in rows:
        item = Evidence(row['source'], row['text'], 0., work_id=row.get('work_id'))
        work, parent = evidence_work_key(item), row.get('parent_id')
        source = evidence_work_key(Evidence(item.source, '', 0.))
        normalized = normalize_evidence_text(item.text)
        signature = (normalized, evidence_shingles(normalized))
        if work in seen_works or source in seen_sources or (parent and parent in seen_parents) or any(
                is_duplicate_evidence(*signature, *prior) for prior in seen_texts):
            duplicates += 1
        seen_works.add(work)
        seen_sources.add(source)
        if parent:
            seen_parents.add(parent)
        seen_texts.append(signature)
    return duplicates


def score(results, questions=GOLDEN_TEST_SET):
    """Score the same complete question set for online and offline runs.

    Hits use answerable cases only. Duplicate rate and evidence length pool the
    returned top five rows. A base-model fallback scores as a decision error.
    """
    cases = {case.id: case for case in questions}
    if set(results) != set(cases) or not cases:
        raise ValueError('Run must contain exactly the selected golden question IDs')
    answerable = hits = correct = duplicates = total_chars = total_evidence = 0
    total_latency = 0.
    for case_id, case in cases.items():
        result = results[case_id]
        decision, latency, evidence = result['decision'], result['latency_s'], result['evidence']
        if (decision not in ('grounded', 'refused', 'base_model_fallback') or type(latency) not in (float, int)
                or not isfinite(latency) or latency < 0 or not isinstance(evidence, list)):
            raise ValueError(f'Invalid result for {case_id}')
        rows = evidence[:5]
        if any(not isinstance(row, dict) or not isinstance(row.get('source'), str)
               or not isinstance(row.get('text'), str) for row in rows):
            raise ValueError(f'Invalid evidence for {case_id}')
        if case.expected_sources:
            answerable += 1
            aliases = [normalize_evidence_text(source) for source in case.expected_sources]
            hits += any(alias in label for row in rows for label in _source_labels(row) for alias in aliases)
        correct += decision == case.expected_decision
        duplicates += _duplicate_count(rows)
        total_chars += sum(len(row['text']) for row in rows)
        total_evidence += len(rows)
        total_latency += latency
    return {'hit_at_5': hits / max(1, answerable), 'duplicate_rate': duplicates / max(1, total_evidence),
            'avg_evidence_chars': total_chars / max(1, total_evidence), 'decision_accuracy': correct / len(cases),
            'avg_latency_s': total_latency / len(cases)}


def evaluate(query, questions=GOLDEN_TEST_SET):
    results = {}
    for case in questions:
        start = perf_counter()
        response = query(case.query)
        results[case.id] = {'decision': response['decision'], 'evidence': response['evidence'],
                            'latency_s': perf_counter() - start}
    return results


def mcp_query(url, *, token=None, timeout=120):
    def query(text):
        session = 'eval_' + uuid4().hex
        headers = {'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream',
                   'MCP-Protocol-Version': '2025-11-25'}
        if token:
            headers['Authorization'] = f'Bearer {token}'
        payload = {'jsonrpc': '2.0', 'id': session, 'method': 'tools/call',
                   'params': {'name': 'smart_rag_query', 'arguments': {'query': text, 'session_id': session, 'force': True}}}
        with urlopen(Request(url, data=json.dumps(payload).encode(), headers=headers), timeout=timeout) as response:
            rpc = json.load(response)  # The repository MCP endpoint is stateless and returns JSON.
        if 'error' in rpc or rpc.get('result', {}).get('isError'):
            raise ValueError('MCP tool call failed')
        result = rpc['result']
        if 'structuredContent' in result:
            return result['structuredContent']
        return json.loads(result['content'][0]['text'])
    return query


def milvus_query(backend, *, confidence=.52):
    service = RAGMemoryService(None, retrieve_docs=backend.retrieve_docs, include_memory_in_rag=False,
                               document_namespace=PHILOSOPHY_COLLECTION, confidence=confidence,
                               settings=lambda: {'rag_mode': 'strict', 'allow_base_model': False})
    principal = Principal('eval_philosophy', 'Philosophy evaluation')

    def query(text):
        return service.smart_rag_query(principal, 'eval_' + uuid4().hex, text, force=True, public_only=True)
    return query


def _read_results(path):
    with path.open(encoding='utf-8') as stream:
        return json.load(stream)['results']


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--offline', type=Path, help='Replay a saved evaluation report.')
    mode.add_argument('--mcp', nargs='?', const='http://127.0.0.1:8073/mcp', metavar='URL')
    mode.add_argument('--milvus', action='store_true', help='Connect directly using MILVUS_URI and BGE configuration.')
    parser.add_argument('--baseline', type=Path, help='Rescore and compare a saved run on the same questions.')
    parser.add_argument('--output', type=Path, help='Write a replayable report with evidence and per-case latencies.')
    args = parser.parse_args(argv)
    if args.offline:
        results = _read_results(args.offline)
    else:
        query = (mcp_query(args.mcp, token=os.getenv('MCP_HTTP_TOKEN')) if args.mcp else
                 milvus_query(MilvusBackend.from_env(docs_collection=PHILOSOPHY_COLLECTION)))
        results = evaluate(query)
    metrics = score(results)
    summary = {'metrics': metrics}
    if args.baseline:
        baseline = score(_read_results(args.baseline))
        summary.update(baseline=baseline, delta={name: value - baseline[name] for name, value in metrics.items()})
    if args.output:
        args.output.write_text(json.dumps({**summary, 'results': results}, ensure_ascii=False, indent=2) + '\n',
                               encoding='utf-8')
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
