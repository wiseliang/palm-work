# 掌心助理联动协议 v1

服务地址：`https://wiseliang.cloud/palm-work/api/v1/`。所有接口都需认证。联动使用设置中生成的令牌，保存在调用服务的环境变量或密钥存储；禁止写进客户端、GitHub、对话或日志。

1.1起所有工作数据与联动令牌按账号隔离。服务端从登录会话/令牌推导用户，忽略客户端传入的user_id等归属字段；相同source/external_id仅在同一账号内去重。GET其他账号事项返回404，不泄露存在性。密码修改、找回和令牌撤销只作用于当前账号。认证成功的受保护接口返回X-Palm-User响应头，供客户端识别跨标签账号切换。

账号接口在`/palm-work/api/`：`POST register`传username、displayName（选填）、password、passwordConfirm；`POST login`传username、password；`POST recover`传username、recoveryCode、password、passwordConfirm；`GET session`返回公开user身份。恢复码为随机32字符，仅注册、改密、找回时返回一次，库内存哈希；找回后旧码失效。个人账号无需手机/邮箱，不调用外部短信服务。

请求头：`Authorization: Bearer <令牌>`；修改请求还需 `Content-Type: application/json`。

## 接口

| 方法与路径 | 用途 |
| --- | --- |
| `GET tasks?status=active&date=2026-11-17` | 列出查看日期及此前未归档事项 |
| `GET tasks?status=all&from=2026-11-01&to=2026-11-30&basis=planned` | 按计划日期范围读取 |
| `GET tasks?status=archived&from=2026-11-01&to=2026-11-30&basis=archived` | 按归档日期范围读取 |
| `GET tasks/:id` | 获取事项最新内容和版本 |
| `POST tasks` | 新增事项，读写令牌可用 |
| `PATCH tasks/:id` | 编辑、完成或恢复，读写令牌可用 |
| `GET changes?after=0` | 增量同步，每页最多200项，返回next游标和hasMore |

列表还可传 `kind=todo/report`、`q=关键词`。日期格式YYYY-MM-DD，范围含首尾日，北京时间。`status`为active/archived/all；默认active。GET响应`{"tasks":[...]}`或`{"task":{...}}`。

新增示例：

```json
{
  "title": "整理本周工作进展",
  "planned_date": "2026-11-17",
  "kind": "todo",
  "needs_report": true,
  "report_to": "部门负责人",
  "notes": "补充已完成和待协调事项",
  "priority": "normal",
  "source": "palm-assistant",
  "external_id": "稳定的原消息或工具调用ID"
}
```

新增成功HTTP201，返回`task`和`duplicate:false`；相同source/external_id重复提交返回HTTP200和原事项，`duplicate:true`，不会修改已存在事项。调用方必须对同一个原始请求复用同一external_id；新的事项使用新ID。不要每次重试随机生成ID。

修改示例：`{"version":1,"notes":"已核对"}`。完成：`{"version":2,"action":"complete"}`。恢复：`{"version":3,"action":"restore"}`。每次修改返回更新后的task；版本冲突HTTP409，必须重新读取并向用户展示差异，不能盲目覆盖。

`complete`根据当前状态执行：普通待办归档；需要汇报的待办转待汇报；待汇报归档。恢复汇报不会恢复成待办。禁止把“完成工作”与“已汇报”混为一次操作。

增量响应：`{"changes":[{"seq":1,"task_id":"...","at":"UTC ISO时间","action":"created","snapshot":{}}],"next":1,"hasMore":false}`。调用方保存next，hasMore=true时继续拉取。变更快照可能包含私人备注，不进入公共日志。

## 建议的后续适配

在掌心助理服务端增加四个工具：`list_work_items`、`create_work_item`、`update_work_item`、`summarize_work_period`。使用当前登录用户明确授权的独立令牌，从以上接口读取并生成日报/周报，不将模型推断写成已完成记录。写入由具体对话指令触发；更改归档或完成状态前依据调用时获取的版本。当前只提供接口契约，尚未安装这些工具。

只读令牌不能访问修改接口；任何联动令牌都不能访问密码、会话、导出和令牌管理接口。Excel由登录用户在App中导出。错误为`{"error":"说明"}`，HTTP400参数错误、401未授权、403权限不足、404事项不存在、409版本/状态冲突、429登录限流。

## 只读总结资料接口

在工作簿设置中选择「总结只读」并生成令牌。该令牌与事项联动令牌分别生成、轮换和撤销。掌心助理端可把它存入当前账号的安全配置，按用户在对话里指定的范围发起查询。同一份授权可用于后续追问。

```http
GET /palm-work/api/v1/review?from=2025-12-15&to=2026-01-15&project=项目名&page=1
Authorization: Bearer <总结只读令牌>
```

可按 `year` 和可选的两位数 `month` 查询，也可用 `from`、`to` 按工作发生日期查询，两端日期均包含。只传一端表示开放另一端，省略时间条件可以跨年搜索。传 `project`、`q`、`type`（photos、video、audio、documents）或 `pending=1` 可进一步筛选。每页最多 50 条，响应的 `next` 为下一页页码或 `null`。每条包含 `id`、`occurred`、`project`、`title`、`outcome`、`link`，以及最多三段已有附件摘录 `evidence`。摘录的 `origin` 为 `text`、`ocr` 或 `speech`。PDF 的 `section` 为页码，PPTX 为幻灯片编号，录音的 `start` 为起始毫秒数。点击 `link` 需要登录工作簿。

追问单条记录时，调用 `GET /palm-work/api/v1/review/:id`。可带 `q` 在该记录的附件文字和录音转写内找相关片段，`page` 和 `next` 用于分页。接口同时给出标题、日期、项目、成果说明和引用链接。

掌心助理端可注册 `search_work_records` 和 `get_work_record_evidence` 两个工具。用户可以在同一对话改变范围、比较两个期间、再按记录 ID 核对出处。调用使用绑定账号的总结只读令牌。草稿保留工作簿链接，附件片段作为参考资料。令牌只可访问这两个读取接口，原件下载和事项修改继续使用工作簿原有权限。掌心助理端的工具注册及用户绑定需在其服务内完成。

立即使用时，可在年度资料库筛选后选择「生成回顾提纲 → 复制提纲」，再粘贴到掌心助理请求总结。

## 掌心助理一键授权

工作簿提供 `GET /palm-work/api/v1/oauth/authorize` 和 `POST /palm-work/api/v1/oauth/token`。登记客户端是 `palm-secretary`，权限是 `review:read`，唯一回调是 `https://ai.wiseliang.cloud/api/workbook/oauth/callback`。授权入口支持 OAuth 授权码和 S256 PKCE。换码使用 `application/x-www-form-urlencoded` 和 `client_secret_basic`。授权申请保留 15 分钟，授权码在同意后 5 分钟内只可兑换一次。

生产通过受保护的服务端变量 `PALM_WORK_OAUTH_CLIENT_SECRET` 配置客户端密钥（64 个十六进制字符）。未配置时授权入口停用。代理不记录 OAuth 路径的访问日志。换码返回的 `account_id` 需要与 `GET /review?page=1` 的 `X-Palm-User` 一致，掌心助理验证后再保存绑定。设置中撤销总结权限同时使手动令牌、一键授权令牌和未兑换的授权码失效。
