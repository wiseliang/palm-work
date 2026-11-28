#!/usr/bin/env bash
set -euo pipefail
PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DATA_DIR=/var/lib/palm-work
sudo install -d -o codex -g codex -m 700 "$DATA_DIR"
sudo tee /etc/systemd/system/palm-work.service >/dev/null <<EOF
[Unit]
Description=Palm Work private task app
After=network.target
[Service]
Type=simple
User=codex
Group=codex
WorkingDirectory=$PROJECT_DIR
Environment=DATA_DIR=$DATA_DIR
Environment=PORT=4538
Environment=COOKIE_SECURE=1
Environment=PUBLIC_URL=https://wiseliang.cloud/palm-work/
Environment=BASE_PATH=/palm-work
Environment=UV_THREADPOOL_SIZE=2
ExecStart=/usr/local/bin/node --v8-pool-size=1 server/index.mjs
Restart=on-failure
RestartSec=3
UMask=0077
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=read-only
ReadWritePaths=$DATA_DIR
PrivateTmp=true
MemoryMax=384M
TasksMax=48
[Install]
WantedBy=multi-user.target
EOF
sudo tee /etc/systemd/system/palm-work-backup.service >/dev/null <<EOF
[Unit]
Description=Consistent Palm Work SQLite backup
[Service]
Type=oneshot
User=codex
Group=codex
ExecStart=/usr/bin/python3 $PROJECT_DIR/scripts/backup.py $DATA_DIR
UMask=0077
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=read-only
ReadWritePaths=$DATA_DIR
EOF
sudo tee /etc/systemd/system/palm-work-backup.timer >/dev/null <<'EOF'
[Unit]
Description=Daily Palm Work backup
[Timer]
OnCalendar=*-*-* 03:30:00 Asia/Shanghai
Persistent=true
RandomizedDelaySec=300
[Install]
WantedBy=timers.target
EOF
sudo tee /etc/nginx/snippets/palm-work.conf >/dev/null <<'EOF'
location = /palm-work { return 302 /palm-work/; }
location ^~ /palm-work/ {
    proxy_pass http://127.0.0.1:4538/;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    client_max_body_size 128k;
    proxy_read_timeout 195s;
    location ~* ^/palm-work/api/v1/oauth(?:/|$) {
        access_log off;
        error_log /var/log/nginx/palm-work-oauth_error.log crit;
        client_max_body_size 4k;
        rewrite ^/palm-work(/.*)$ $1 break;
        proxy_pass http://127.0.0.1:4538;
    }
    location ~ "^/palm-work/api/materials/transfers/[a-f0-9-]{36}$" {
        client_max_body_size 2m;
        proxy_http_version 1.1;
        rewrite ^/palm-work(/.*)$ $1 break;
        proxy_pass http://127.0.0.1:4538;
    }
    location ~ "^/palm-work/api/materials/export-jobs/[a-f0-9-]{36}/download$" {
        proxy_buffering off;
        rewrite ^/palm-work(/.*)$ $1 break;
        proxy_pass http://127.0.0.1:4538;
    }
    location ~ ^/palm-work/api/materials/(?:[a-f0-9-]+/)?upload$ {
        client_max_body_size 76m;
        proxy_request_buffering off;
        proxy_http_version 1.1;
        rewrite ^/palm-work(/.*)$ $1 break;
        proxy_pass http://127.0.0.1:4538;
    }
}
EOF
sudo python3 - <<'PY'
from pathlib import Path
from datetime import datetime,timezone
import shutil,subprocess
p=Path('/etc/nginx/sites-enabled/wiseliang.cloud').resolve()
s=p.read_text()
line='    include /etc/nginx/snippets/palm-work.conf;\n'
if line not in s:
    anchor='    root /var/www/wiseliang.cloud;'
    if anchor not in s: raise RuntimeError('Expected site config anchor is missing')
    backup=Path('/var/backups/palm-work')
    backup.mkdir(parents=True,exist_ok=True,mode=0o700)
    old=backup/('nginx-'+datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')+'.conf')
    shutil.copy2(p,old)
    p.write_text(s.replace(anchor,line+'\n'+anchor,1))
    check=subprocess.run(['/usr/sbin/nginx','-t'],capture_output=True)
    if check.returncode:
        shutil.copy2(old,p)
        raise RuntimeError('Nginx validation failed; original config restored')
PY
sudo /usr/sbin/nginx -t
sudo systemctl daemon-reload
sudo systemctl enable --now palm-work.service palm-work-backup.timer
sudo systemctl restart palm-work.service
for attempt in 1 2 3 4 5; do
  if curl -fsS http://127.0.0.1:4538/api/health >/dev/null; then break; fi
  sleep 1
done
curl -fsS http://127.0.0.1:4538/api/health
sudo systemctl reload nginx
sudo systemctl start palm-work-backup.service
echo '部署完成：https://wiseliang.cloud/palm-work/'
