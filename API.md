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
