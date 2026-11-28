#!/usr/bin/env python3
"""Snapshot the database and all attachments reachable from that snapshot."""
import os
import shutil
import sqlite3
import sys
import tempfile
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID


def backup(data, target):
    stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
    staging = Path(tempfile.mkdtemp(prefix='.partial-', dir=target))
    database = staging / 'work.db'
    attachments = staging / 'material-files'
    attachments.mkdir(mode=0o700)
    try:
        with closing(sqlite3.connect('file:' + str(data / 'work.db') + '?mode=ro', uri=True)) as source:
            with closing(sqlite3.connect(database)) as destination:
                source.backup(destination)
                if destination.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
                    raise RuntimeError('Backup integrity check failed')
                destination.execute('PRAGMA journal_mode=DELETE')
                if destination.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='material_files'").fetchone():
                    columns = {row[1] for row in destination.execute('PRAGMA table_info(material_files)')}
                    query = 'SELECT id,size FROM material_files'
                    if 'storage' in columns:
                        query += " WHERE storage='local'"
                    for identifier, size in destination.execute(query):
                        if str(UUID(identifier)) != identifier:
                            raise RuntimeError('Invalid attachment ID')
                        link = attachments / identifier
                        os.link(data / 'material-files' / identifier, link)
                        if link.stat().st_size != size:
                            raise RuntimeError('Attachment size does not match saved metadata')
        os.chmod(database, 0o600)
        staging.replace(target / ('backup-' + stamp))
    finally:
        if staging.exists():
            shutil.rmtree(staging)


data = Path(sys.argv[1] if len(sys.argv) > 1 else '/var/lib/palm-work')
target = data / 'backups'
target.mkdir(mode=0o700, parents=True, exist_ok=True)
os.chmod(target, 0o700)
for attempt in range(3):
    try:
        backup(data, target)
        break
    except FileNotFoundError:
        if attempt == 2:
            raise
for old in sorted(target.glob('backup-*'), reverse=True)[14:]:
    if old.is_dir():
        shutil.rmtree(old)
    elif old.suffix == '.sqlite3':
        old.unlink()
print('工作簿数据库和本地原件已完成一致性备份')
