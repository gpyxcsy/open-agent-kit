import json
import math
import tempfile
import unittest
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path

from mcp_hub.retention import Archive, MemoryRetentionEngine, MemoryItem, bounded_retention, reinforce, retention_score
from mcp_hub.mem0_adapter import SQLiteMemoryAdapter


class RetentionCapTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime(2026, 1, 1, tzinfo=UTC)
        self.item = MemoryItem.create('alice', 'personal', 'important fact', now=self.now,
                                      source_type='user_explicit', utility_score=.8)

    def test_create_and_reinforce_are_bounded_including_pins(self):
        for pin in (False, True):
            item = MemoryItem.create('alice', 'personal', 'fact', now=self.now,
                                     stability_days=1300, is_pinned=pin)
            self.assertEqual(item.stability_days, 365)
            for i in range(1, 100):
                item = reinforce(item, self.now + timedelta(days=i), boost=1e308)
                self.assertLessEqual(item.stability_days, 365)
                self.assertTrue(math.isfinite(retention_score(item, self.now + timedelta(days=i))))
            self.assertEqual(item.is_pinned, pin)

    def test_same_access_event_is_not_reinforced_twice(self):
        at = self.now + timedelta(days=1)
        item = reinforce(self.item, at, cooldown_hours=0, boost=2)
        again = reinforce(item, at, cooldown_hours=0, boost=2)
        self.assertEqual(item, again)
        self.assertEqual(item.access_count, 1)

    def test_legacy_nonfinite_and_large_half_lives_are_safe(self):
        for value in (1300, float('inf'), float('nan'), -3):
            item = bounded_retention(replace(self.item, stability_days=value))
            self.assertGreater(item.stability_days, 0)
            self.assertLessEqual(item.stability_days, 365)
            self.assertTrue(math.isfinite(retention_score(item, self.now)))
        with self.assertRaises(ValueError):
            MemoryItem.create('alice', 'personal', 'fact', stability_days=float('nan'))

    def test_score_is_rank_strength_not_probability_and_preserves_counter(self):
        item = replace(self.item, access_count=1000000)
        self.assertGreater(retention_score(item, self.now), 1)
        self.assertEqual(bounded_retention(item).access_count, 1000000)

    def test_expired_score_is_zero_and_pins_are_exempt(self):
        expired = replace(self.item, last_accessed_at=self.now - timedelta(days=366))
        pinned = replace(expired, is_pinned=True)
        verified = replace(expired, source_type='verified_case')
        self.assertEqual(retention_score(expired, self.now), 0.0)
        self.assertGreater(retention_score(pinned, self.now), 0.0)
        self.assertGreater(retention_score(verified, self.now), 0.0)

    def test_expired_archive_success_removes_active_and_failure_retains(self):
        class Memory:
            def __init__(self, item): self.item = item; self.removed = []
            def list_items(self, user, zone): return [self.item]
            def delete_ids(self, user, ids): self.removed.extend(ids); return list(ids)
        expired = replace(self.item, last_accessed_at=self.now - timedelta(days=366))
        memory = Memory(expired)
        archive = Archive(tempfile.mkdtemp())
        result = MemoryRetentionEngine(memory, archive).prune_and_archive('alice', 'personal', now=self.now)
        self.assertEqual(result['deleted'], [expired.memory_id])
        self.assertIn({'id': expired.memory_id, 'action': 'archived_expired'}, result['audit'])
        class BadArchive:
            def save(self, item, sync=None): raise RuntimeError('offline')
        memory = Memory(expired)
        result = MemoryRetentionEngine(memory, BadArchive()).prune_and_archive('alice', 'personal', now=self.now)
        self.assertEqual(memory.removed, [])
        self.assertIn({'id': expired.memory_id, 'action': 'archive_expired_deferred'}, result['audit'])

    def test_read_write_and_explicit_migration_preserve_content_and_ids(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = SQLiteMemoryAdapter(Path(tmp) / 'mem.sqlite')
            try:
                db.upsert(self.item)
                payload = json.loads(db._db.execute('SELECT payload FROM memories').fetchone()[0])
                payload['stability_days'] = 1300
                db._db.execute('UPDATE memories SET payload=?', (json.dumps(payload),))
                db._db.commit()
                self.assertEqual(db.list_items('alice')[0].stability_days, 365)
                self.assertEqual(db.clamp_retention_metadata()['changed'], 1)
                self.assertEqual(db.clamp_retention_metadata(dry_run=False)['changed'], 1)
                self.assertEqual(db.clamp_retention_metadata()['changed'], 0)
                item = db.list_items('alice')[0]
                self.assertEqual((item.memory_id, item.content), (self.item.memory_id, self.item.content))
                self.assertEqual(db.update_item('alice', item.memory_id, stability_days=9999).stability_days, 365)
            finally:
                db.close()
