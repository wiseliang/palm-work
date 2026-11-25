#!/usr/bin/env python3
"""Check the deployed HTTPS service without creating any work items or changing passwords."""
from pathlib import Path
from http.cookiejar import CookieJar
import json
import urllib.request
import urllib.error

base='https://wiseliang.cloud/palm-work/'
jar=CookieJar()
opener=urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
opener.addheaders=[('User-Agent','Mozilla/5.0 (Linux; Android 13; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0.0.0 Mobile Safari/537.36 PalmWork/1.0')]
def request(route,body=None):
    raw=json.dumps(body).encode() if body is not None else None
    req=urllib.request.Request(base+route,data=raw,headers={'Content-Type':'application/json','Origin':'https://wiseliang.cloud'} if body is not None else {})
    try:
        with opener.open(req,timeout=20) as response:
            return response.status,response.read(),response.headers
    except urllib.error.HTTPError as error:
        return error.code,error.read(),error.headers

status,raw,_=request('api/health')
assert status==200 and json.loads(raw)['ok']
status,raw,_=request('')
assert status==200 and '掌心工作簿' in raw.decode()
assert 'register-form' in raw.decode() and 'recover-form' in raw.decode()
for filename in ['app.js','style.css','manifest.webmanifest']:
    assert request(filename)[0]==200,filename
assert request('api/v1/tasks')[0]==401
password_file=Path('/var/lib/palm-work/initial-password.txt')
if password_file.exists():
    status,raw,headers=request('api/login',{'username':'owner','password':password_file.read_text().strip()})
    assert status==200 and json.loads(raw)['mustChange']
    cookie=headers.get('Set-Cookie','')
    for flag in ['HttpOnly','Secure','SameSite=Lax','Path=/palm-work/']:
        assert flag in cookie,flag
    status,raw,_=request('api/session')
    assert status==200 and json.loads(raw)['authenticated']
    assert json.loads(raw)['user']['username']=='owner'
    assert request('api/v1/tasks')[0]==403
    assert request('api/logout',{})[0]==200
    assert request('api/v1/tasks')[0]==401
print('公网HTTPS检查通过：页面与资源、登录Cookie、首次改密拦截、未授权拒绝及退出会话；未创建工作记录。')
