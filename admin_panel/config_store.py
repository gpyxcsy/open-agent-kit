"""Shared SQLite runtime controls, profiles and draft decisions."""
from contextlib import closing, contextmanager
from datetime import UTC, datetime, timedelta
import json
import os
from pathlib import Path
import re
import sqlite3
from uuid import uuid4

from mcp_hub.rag_mem_service import MEMORY_POLICY_DEFAULTS, MEMORY_POLICY_RANGES, Principal, normalize_memory_policy_value
from mcp_hub.security import safe_identifier, unsafe_reason

from .channel_hub import MCP_TARGET_LABELS, load_builtin_presets, preset_catalog_entry

DEFAULTS = {
    'active_persona': 'se_partner', 'custom_persona_prompt': '', 'chat_model': 'gpt-6.2-sol',
    'rag_mode': 'auto', 'read_comments': False, 'use_memory': True, 'allow_base_model': True,
    'auto_reply_tieba': False, 'kb_epoch': 0, 'custom_presets': {},
    'compaction_threshold_ratio': 0.45, 'compaction_retain_ratio': 0.08,
    'compaction_max_tokens': 4096,
    'compaction_summarization_provider': '',
    'compaction_summarization_model': '',
    'compaction_sync_archive': True, 'strict_acl': False,
    **MEMORY_POLICY_DEFAULTS,
}
COMPACTION_RANGES = {
    'compaction_threshold_ratio': (0.10, 0.90),
    'compaction_retain_ratio': (0.01, 0.50),
}
_COMPACTION_INT_RANGES = {
    'compaction_max_tokens': (512, 32768),
}
_COMPACTION_PROVIDER_RE = re.compile(r'^[A-Za-z0-9._-]{1,64}$')
_COMPACTION_MODEL_RE = re.compile(r'^[A-Za-z0-9._:/-]{1,128}$')
_COMPACTION_PAIR_KEYS = ('compaction_summarization_provider', 'compaction_summarization_model')


CHANNELS = frozenset({'feishu', 'qq'})
PERSONAS = frozenset({
    'se_partner', 'sister', 'strict_ops', 'orthodox_marxist', 'tieba_readonly',
    'ops_engineer', 'code_architect', 'kb_assistant',
})
_PRESET_ID = re.compile(r'[a-z0-9-]{2,48}')
_SUBJECT_ID = re.compile(r'[A-Za-z0-9_.:-]{1,128}')
_ACL_BITS = re.compile(r'[r-][w-][x-]')
_ACL_DEFAULT_BITS = {'owner': 'rwx', 'group': 'r--', 'other': 'r--'}


def _safe_subject_id(subject_id):
    if not isinstance(subject_id, str) or not _SUBJECT_ID.fullmatch(subject_id) or '..' in subject_id:
        raise ValueError('invalid_subject_id')
    return subject_id


def _validate_acl_bits(bits):
    if not isinstance(bits, str) or not _ACL_BITS.fullmatch(bits):
        raise ValueError('invalid_acl_bits')


def _validate_acl_note(note):
    if not isinstance(note, str) or len(note) > 500 or unsafe_reason(note):
        raise ValueError('invalid_acl_note')


def _effective_acl(subject_id, row, now):
    role, group_id, base = (row['role'], row['group_id'], row['mode_bits']) if row else ('other', '', 'r--')
    until = row['elevated_until'] if row else ''
    elevation = row['elevated_bits'] if until and now < datetime.fromisoformat(until) else ''
    effective = ''.join(bit if bit in base or bit in elevation else '-' for bit in 'rwx')
    return {
        'subject_id': subject_id, 'role': role, 'group_id': group_id, 'listed': row is not None,
        'base_bits': base, 'effective_bits': effective,
        'elevated': bool(elevation), 'elevated_bits': elevation, 'elevated_until': until if elevation else '',
        'can_read': 'r' in effective, 'can_write': 'w' in effective, 'can_exec': 'x' in effective,
        'can_manage_acl': role == 'owner',
        'can_read_memory': 'r' in effective and (role == 'owner' or role == 'group' and bool(group_id)),
        'can_write_memory': 'w' in effective,
        'can_write_workspace': 'w' in effective,
        'can_exec_scripts': 'x' in effective,
    }


def _validate_preset_id(preset_id):
    if not isinstance(preset_id, str) or not _PRESET_ID.fullmatch(preset_id):
        raise ValueError('invalid preset id')


def _builtin_personas():
    return PERSONAS | {key for row in load_builtin_presets() for key in (row['id'], row['config_key'])}


def _builtin_preset(preset_id):
    return next((row for row in load_builtin_presets() if preset_id in (row['id'], row['config_key'])), None)



class ConfigStore:
    def __init__(self, path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.models = {'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.2-astra', 'deepseek-chat'}
        self.models.update(model.strip() for model in os.getenv('OAK_CHAT_MODELS', '').split(',') if model.strip())
        with self._connect() as db:
            db.execute('PRAGMA journal_mode=WAL')
            db.executescript('''
                CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS users_profile (user_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, style_note TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS channel_grants (user_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL,
                    channels TEXT NOT NULL, note TEXT NOT NULL, updated_at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS principal_acl (
                    subject_id TEXT PRIMARY KEY, role TEXT NOT NULL, group_id TEXT NOT NULL,
                    mode_bits TEXT NOT NULL, elevated_bits TEXT NOT NULL, elevated_until TEXT NOT NULL,
                    note TEXT NOT NULL, updated_at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS pending_drafts (id TEXT PRIMARY KEY, platform TEXT NOT NULL,
                    thread_id TEXT NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL,
                    created_at TEXT NOT NULL, posted_at REAL);
            ''')
            defaults = DEFAULTS.copy()
            default_model = os.getenv('OAK_DEFAULT_CHAT_MODEL', defaults['chat_model'])
            if default_model not in self.models:
                raise ValueError('invalid OAK_DEFAULT_CHAT_MODEL')
            defaults['chat_model'] = default_model
            db.executemany('INSERT OR IGNORE INTO config VALUES (?, ?)',
                           ((key, json.dumps(value)) for key, value in defaults.items()))

    @contextmanager
    def _connect(self):
        with closing(sqlite3.connect(self.path, timeout=15)) as db, db:
            db.row_factory = sqlite3.Row
            yield db

    def get_config(self):
        with self._connect() as db:
            return {key: json.loads(value) for key, value in db.execute('SELECT key,value FROM config')}

    def get_memory_policy(self):
        config = self.get_config()
        return {key: config[key] for key in MEMORY_POLICY_DEFAULTS}

    def save_memory_policy(self, updates):
        if unknown := updates.keys() - MEMORY_POLICY_DEFAULTS.keys():
            raise ValueError(f'invalid memory policy fields: {", ".join(sorted(unknown))}')
        config = self.update_config(updates)
        return {key: config[key] for key in MEMORY_POLICY_DEFAULTS}

    def update_config(self, updates):
        choices = {'rag_mode': {'auto', 'strict', 'off'}, 'chat_model': self.models}
        updates = updates.copy()
        for key, value in updates.items():
            if key in MEMORY_POLICY_RANGES or key == 'mem_auto_prune_on_write':
                updates[key] = normalize_memory_policy_value(key, value)
            elif key in COMPACTION_RANGES:
                minimum, maximum = COMPACTION_RANGES[key]
                if type(value) not in (int, float) or not minimum <= value <= maximum:
                    raise ValueError(f'{key} must be a number between {minimum} and {maximum}')
                updates[key] = float(value)
            elif key in _COMPACTION_INT_RANGES:
                minimum, maximum = _COMPACTION_INT_RANGES[key]
                if type(value) is not int or not minimum <= value <= maximum:
                    raise ValueError(f'{key} must be an integer between {minimum} and {maximum}')
                updates[key] = value
            elif key in _COMPACTION_PAIR_KEYS:
                if type(value) is not str:
                    raise ValueError(f'{key} must be a string')
                cleaned = value.strip()
                pattern = _COMPACTION_PROVIDER_RE if key == 'compaction_summarization_provider' else _COMPACTION_MODEL_RE
                if cleaned and not pattern.fullmatch(cleaned):
                    raise ValueError(f'invalid {key}')
                updates[key] = cleaned
            elif key not in DEFAULTS or key in ('kb_epoch', 'custom_presets') or type(value) is not type(DEFAULTS[key]):
                raise ValueError(f'invalid config field: {key}')
            if key in choices and value not in choices[key]:
                raise ValueError(f'invalid choice: {key}')
            if key == 'custom_persona_prompt' and len(value) > 8000:
                raise ValueError('custom persona prompt exceeds 8000 characters')
        builtin = _builtin_personas() if 'active_persona' in updates else ()
        validate_ratios = not COMPACTION_RANGES.keys().isdisjoint(updates)
        validate_compaction_pair = not set(_COMPACTION_PAIR_KEYS).isdisjoint(updates)
        with self._connect() as db:
            if 'active_persona' in updates or validate_ratios or validate_compaction_pair:
                db.execute('BEGIN IMMEDIATE')
            if 'active_persona' in updates:
                active = updates['active_persona']
                if active not in builtin and active not in self._read_config_value(db, 'custom_presets'):
                    raise ValueError('invalid choice: active_persona')
            if validate_ratios:
                threshold, retain = (updates[key] if key in updates else self._read_config_value(db, key)
                                     for key in COMPACTION_RANGES)
                if retain >= threshold:
                    raise ValueError('compaction_retain_ratio must be less than compaction_threshold_ratio')
            if validate_compaction_pair:
                provider, model = (updates[key] if key in updates else self._read_config_value(db, key)
                                   for key in _COMPACTION_PAIR_KEYS)
                if bool(provider) != bool(model):
                    raise ValueError('compaction_summarization_provider and compaction_summarization_model must both be set or both be empty')
            if not MEMORY_POLICY_DEFAULTS.keys().isdisjoint(updates):
                cap = updates.get('mem_max_stability_days', self._read_config_value(db, 'mem_max_stability_days'))
                for key in ('mem_default_stability_days', 'mem_deep_stability_days'):
                    value = updates.get(key, self._read_config_value(db, key))
                    updates[key] = min(value, cap)
            db.executemany('UPDATE config SET value=? WHERE key=?', ((json.dumps(value), key) for key, value in updates.items()))
            if not MEMORY_POLICY_DEFAULTS.keys().isdisjoint(updates):
                db.execute("UPDATE config SET value=CAST(value AS INTEGER)+1 WHERE key='kb_epoch'")
            return {key: json.loads(value) for key, value in db.execute('SELECT key,value FROM config')}

    @staticmethod
    def _read_config_value(db, key):
        return json.loads(db.execute('SELECT value FROM config WHERE key=?', (key,)).fetchone()[0])

    def list_custom_presets(self):
        with self._connect() as db:
            presets = self._read_config_value(db, 'custom_presets')
            return [presets[preset_id] for preset_id in sorted(presets)]

    def upsert_custom_preset(self, id, name, description='', scope='', mcp_target='private', prefix=''):
        builtin = _builtin_preset(id)
        preset_id = builtin['id'] if builtin is not None else id
        _validate_preset_id(preset_id)
        preset = {'id': preset_id, 'name': name, 'description': description, 'scope': scope,
                  'mcp_target': mcp_target, 'prefix': prefix}
        if any(not isinstance(value, str) for value in preset.values()) or not name.strip():
            raise ValueError('invalid preset fields')
        if mcp_target not in MCP_TARGET_LABELS or len(prefix) > 8000:
            raise ValueError('invalid preset MCP target or prefix')
        with self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            presets = self._read_config_value(db, 'custom_presets')
            if builtin is not None:
                presets.pop(builtin['config_key'], None)
            presets[preset_id] = preset
            db.execute("UPDATE config SET value=? WHERE key='custom_presets'", (json.dumps(presets),))
        return preset_catalog_entry(preset, builtin)

    def delete_custom_preset(self, preset_id):
        builtin = _builtin_preset(preset_id)
        if builtin is None:
            _validate_preset_id(preset_id)
            keys = (preset_id,)
        else:
            keys = (builtin['id'], builtin['config_key'])
        with self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            presets = self._read_config_value(db, 'custom_presets')
            if not any(key in presets for key in keys):
                if builtin is not None:
                    raise PermissionError('内置默认预设不可删除，仅可恢复已修改的预设')
                return None
            for key in keys:
                presets.pop(key, None)
            db.execute("UPDATE config SET value=? WHERE key='custom_presets'", (json.dumps(presets),))
            if builtin is not None:
                return {'deleted': True, 'restored_default': True}
            if self._read_config_value(db, 'active_persona') == preset_id:
                db.execute("UPDATE config SET value=? WHERE key='active_persona'",
                           (json.dumps(DEFAULTS['active_persona']),))
            return {'deleted': True}

    def increment_epoch(self):
        with self._connect() as db:
            return db.execute("UPDATE config SET value=CAST(value AS INTEGER)+1 WHERE key='kb_epoch' RETURNING CAST(value AS INTEGER)").fetchone()[0]

    def list_profiles(self):
        with self._connect() as db:
            return [dict(row) for row in db.execute('SELECT * FROM users_profile ORDER BY user_id')]

    def get_profile(self, user_id):
        with self._connect() as db:
            row = db.execute('SELECT * FROM users_profile WHERE user_id=?', (_safe_subject_id(user_id),)).fetchone()
            return dict(row) if row else None

    def upsert_profile(self, user_id, display_name, style_note=''):
        principal = Principal(user_id, display_name, style_note)
        with self._connect() as db:
            row = db.execute('''INSERT INTO users_profile VALUES (?,?,?) ON CONFLICT(user_id)
                             DO UPDATE SET display_name=excluded.display_name,style_note=excluded.style_note RETURNING *''',
                             (principal.user_id, principal.display_name, principal.style_note)).fetchone()
            return dict(row)

    def delete_profile(self, user_id):
        with self._connect() as db:
            return bool(db.execute('DELETE FROM users_profile WHERE user_id=?', (_safe_subject_id(user_id),)).rowcount)

    @staticmethod
    def _channel_grant(row):
        return {**dict(row), 'enabled': bool(row['enabled']), 'channels': json.loads(row['channels'])}

    def list_channel_grants(self):
        with self._connect() as db:
            return [self._channel_grant(row) for row in db.execute('SELECT * FROM channel_grants ORDER BY user_id')]

    def get_channel_grant(self, user_id):
        with self._connect() as db:
            row = db.execute('SELECT * FROM channel_grants WHERE user_id=?', (safe_identifier(user_id),)).fetchone()
            return self._channel_grant(row) if row is not None else None

    def upsert_channel_grant(self, user_id, enabled, channels=(), note=''):
        user_id = safe_identifier(user_id)
        if type(enabled) is not bool:
            raise ValueError('invalid_channel_grant_enabled')
        if not isinstance(channels, (list, tuple)) or any(
            not isinstance(channel, str) or channel not in CHANNELS for channel in channels
        ):
            raise ValueError('invalid_channels')
        if not isinstance(note, str) or len(note) > 500 or unsafe_reason(note):
            raise ValueError('invalid_channel_grant_note')
        with self._connect() as db:
            row = db.execute('''INSERT INTO channel_grants (user_id, enabled, channels, note, updated_at)
                VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET enabled=excluded.enabled,
                channels=excluded.channels, note=excluded.note, updated_at=excluded.updated_at RETURNING *''',
                (user_id, enabled, json.dumps(list(dict.fromkeys(channels))), note, datetime.now(UTC).isoformat())).fetchone()
            return self._channel_grant(row)

    def delete_channel_grant(self, user_id):
        with self._connect() as db:
            return bool(db.execute('DELETE FROM channel_grants WHERE user_id=?', (safe_identifier(user_id),)).rowcount)

    def is_channel_authorized(self, user_id, channel):
        if not isinstance(channel, str) or channel not in CHANNELS:
            return False
        try:
            grant = self.get_channel_grant(user_id)
        except ValueError:
            return False
        return bool(grant and grant['enabled'] and channel in grant['channels'])

    def resolve_acl(self, subject_id, *, now=None):
        subject_id = _safe_subject_id(subject_id)
        with self._connect() as db:
            row = db.execute('SELECT * FROM principal_acl WHERE subject_id=?', (subject_id,)).fetchone()
        return _effective_acl(subject_id, row, now if now is not None else datetime.now(UTC))

    resolve_principal_acl = resolve_acl

    def list_acl(self):
        with self._connect() as db:
            rows = db.execute('SELECT * FROM principal_acl ORDER BY subject_id').fetchall()
        now = datetime.now(UTC)
        return [dict(row) | _effective_acl(row['subject_id'], row, now) for row in rows]

    def upsert_acl(self, subject_id, role, *, group_id='', mode_bits=None, note=''):
        _safe_subject_id(subject_id)
        if not isinstance(role, str) or role not in _ACL_DEFAULT_BITS:
            raise ValueError('invalid_acl_role')
        if group_id != '':
            _safe_subject_id(group_id)
        mode_bits = _ACL_DEFAULT_BITS[role] if mode_bits is None else mode_bits
        _validate_acl_bits(mode_bits)
        _validate_acl_note(note)
        with self._connect() as db:
            now = datetime.now(UTC)
            row = db.execute('''INSERT INTO principal_acl VALUES (?, ?, ?, ?, '', '', ?, ?)
                ON CONFLICT(subject_id) DO UPDATE SET role=excluded.role, group_id=excluded.group_id,
                mode_bits=excluded.mode_bits, note=excluded.note, updated_at=excluded.updated_at RETURNING *''',
                (subject_id, role, group_id, mode_bits, note, now.isoformat())).fetchone()
        return dict(row) | _effective_acl(subject_id, row, datetime.now(UTC))

    def grant_temp_elevation(self, subject_id, elevated_bits, ttl_minutes, *, note=''):
        _safe_subject_id(subject_id)
        _validate_acl_bits(elevated_bits)
        if elevated_bits == '---' or type(ttl_minutes) is not int or not 1 <= ttl_minutes <= 10080:
            raise ValueError('invalid_acl_elevation')
        _validate_acl_note(note)
        with self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            now = datetime.now(UTC)
            until = now + timedelta(minutes=ttl_minutes)
            row = db.execute('''INSERT INTO principal_acl VALUES (?, 'other', '', 'r--', ?, ?, ?, ?)
                ON CONFLICT(subject_id) DO UPDATE SET elevated_bits=excluded.elevated_bits,
                elevated_until=excluded.elevated_until, updated_at=excluded.updated_at,
                note=CASE WHEN excluded.note='' THEN principal_acl.note ELSE excluded.note END RETURNING *''',
                (subject_id, elevated_bits, until.isoformat(), note, now.isoformat())).fetchone()
        return dict(row) | _effective_acl(subject_id, row, datetime.now(UTC))

    def revoke_temp_elevation(self, subject_id):
        with self._connect() as db:
            return bool(db.execute('''UPDATE principal_acl SET elevated_bits='', elevated_until='', updated_at=?
                WHERE subject_id=?''', (datetime.now(UTC).isoformat(), _safe_subject_id(subject_id))).rowcount)

    def delete_acl(self, subject_id):
        with self._connect() as db:
            return bool(db.execute('DELETE FROM principal_acl WHERE subject_id=?', (_safe_subject_id(subject_id),)).rowcount)

    def create_draft(self, platform, thread_id, content):
        safe_identifier(platform)
        if not thread_id or len(thread_id) > 300 or not content.strip() or len(content) > 32000 or unsafe_reason(content):
            raise ValueError('invalid_draft')
        with self._connect() as db:
            row = db.execute('INSERT INTO pending_drafts VALUES (?,?,?,?,?,?,NULL) RETURNING *',
                             (uuid4().hex, platform, thread_id, content, 'pending', datetime.now(UTC).isoformat())).fetchone()
            return dict(row)

    def get_draft(self, draft_id):
        with self._connect() as db:
            row = db.execute('SELECT * FROM pending_drafts WHERE id=?', (safe_identifier(draft_id),)).fetchone()
            return dict(row) if row else None

    def list_drafts(self):
        with self._connect() as db:
            return [dict(row) for row in db.execute('SELECT * FROM pending_drafts ORDER BY created_at DESC LIMIT 500')]

    def set_draft_status(self, draft_id, status):
        if status not in ('approved', 'rejected'):
            raise ValueError('invalid_draft_status')
        with self._connect() as db:
            row = db.execute("UPDATE pending_drafts SET status=? WHERE id=? AND status='pending' RETURNING *",
                             (status, safe_identifier(draft_id))).fetchone()
            if row is None:
                raise LookupError('draft_unavailable')
            return dict(row)

    def claim_draft(self, draft_id, *, now, day_start, cooldown, daily_limit):
        """Reserve a global per-platform send slot before starting external I/O."""
        with self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            draft = db.execute("SELECT * FROM pending_drafts WHERE id=? AND status='approved'",
                               (safe_identifier(draft_id),)).fetchone()
            if draft is None:
                return None
            count, latest, inflight = db.execute('''SELECT count(CASE WHEN posted_at>=? THEN 1 END), max(posted_at),
                count(CASE WHEN status='sending' THEN 1 END) FROM pending_drafts
                WHERE platform=? AND status IN ('sending','posted','uncertain')''', (day_start, draft['platform'])).fetchone()
            if inflight or count >= daily_limit or (latest is not None and now - latest < cooldown):
                return None
            return dict(db.execute("UPDATE pending_drafts SET status='sending',posted_at=? WHERE id=? RETURNING *",
                                   (now, draft_id)).fetchone())

    def finish_draft(self, draft_id, *, sent):
        with self._connect() as db:
            return dict(db.execute("UPDATE pending_drafts SET status=? WHERE id=? AND status='sending' RETURNING *",
                                   ('posted' if sent else 'uncertain', safe_identifier(draft_id))).fetchone())

    def defer_draft(self, draft_id):
        with self._connect() as db:
            return dict(db.execute("UPDATE pending_drafts SET status='pending' WHERE id=? AND status='approved' RETURNING *",
                                   (safe_identifier(draft_id),)).fetchone())
