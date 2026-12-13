# Webhook 签名格式

MohoBot 的平台 webhook 入口：`POST /api/v1/webhooks/platforms/{webhook_uuid}`
（GET 同路径为 hub verify）。注册方式见 bot 配置的 `webhook:` 段
（`uuid` + `secretEnv`，密钥只放环境变量，不落盘）。

入站签名支持**两种格式，任一通过即可**。新对接请用标准格式；
Moho 格式保留给既有发送方，不会移除。两种格式的校验都是
timing-safe 比较；密钥未配置时一律拒绝，绝不接受未签名流量。

## 1. 标准格式（GitHub 式，推荐）

与 GitHub Webhooks 完全一致：对**原始请求 body 字节**做
HMAC-SHA256，十六进制小写，加 `sha256=` 前缀放进头里。

```http
POST /api/v1/webhooks/platforms/<uuid> HTTP/1.1
Content-Type: application/json
X-Hub-Signature-256: sha256=<hex hmac-sha256(secret, raw-body-bytes)>
X-GitHub-Delivery: <每次投递唯一的 id>      （可选，强烈建议）
X-GitHub-Event: <事件类型>                  （可选）
```

- 签的是线上传输的**原始字节**：body 怎么序列化就怎么签，
  键序、空格都不用管（服务端按收到的字节验）。GitHub 仓库
  webhook 把 Payload URL 指向本入口、Secret 填与 `secretEnv`
  相同的密钥即可直接投递。
- GitHub 不带时间戳头，所以防重放靠去重：`X-GitHub-Delivery`
  （或 `X-Moho-Webhook-Id`）作事件键，同一 id 重放返回
  `duplicate: true` 且不重复进管线；两个 id 头都缺失时用签名
  本身作键，同一 body 原样重放同样被拦。**注意**：无 id 时
  两次内容完全相同的合法投递会被当重放——请带唯一 delivery id。
- 若同时带了 `X-Moho-Webhook-Timestamp` 且与服务器时间差
  超过 300 秒，即使标准签名正确也拒绝（过期时间戳不放行）。

发送方示例（Node）：

```js
import { createHmac } from 'node:crypto';

const body = JSON.stringify({ type: 'message', content: 'ping', author_id: 'u1' });
const signature = 'sha256=' + createHmac('sha256', secret).update(body, 'utf8').digest('hex');
await fetch(url, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-hub-signature-256': signature,
    'x-github-delivery': crypto.randomUUID(),
  },
  body, // 必须原样发送上面签过的字符串，不要再序列化一遍
});
```

接收方验签示例（Python，通用写法，验任何 GitHub 式投递）：

```python
import hashlib, hmac

def verify(secret: bytes, raw_body: bytes, header: str) -> bool:
    expected = 'sha256=' + hmac.new(secret, raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, header)  # 常时比较，勿用 ==
```

## 2. Moho 格式（既有发送方兼容）

```http
POST /api/v1/webhooks/platforms/<uuid> HTTP/1.1
Content-Type: application/json
X-Moho-Webhook-Timestamp: <unix 秒>
X-Moho-Webhook-Signature: sha256=<hex hmac-sha256(secret, "<timestamp>.<canonical-json>")>
X-Moho-Webhook-Id: <事件 id>                （可选）
```

- `canonical-json`：键递归排序、无空格的紧凑 JSON
  （实现见 `src/admin/v1/domains/webhooks.ts` 的 `canonicalJson` /
  `signWebhookPayload` 导出）。
- 时间戳与服务器时间差超过 300 秒拒绝（防重放窗口）；
  本格式缺时间戳头不通过。
- 去重键同上：`X-Moho-Webhook-Id`，缺失时用签名本身。

## 出站投递（发送方同时带两种头）

MohoBot 目前没有出站订阅/投递子系统（AstrBot v1 表面无订阅
管理路由）。将来接投递、或写外部发送方想同时兼容两种接收方时，
用 `buildWebhookDeliveryHeaders(secret, body, { eventId })` 导出
（`src/admin/v1/domains/webhooks.ts`）：一次产出应原样发送的
body 字节和全部头——`X-Hub-Signature-256`（标准格式，签原始
字节）+ `X-Moho-Webhook-Timestamp` / `X-Moho-Webhook-Signature`
（Moho 格式）+ 可选 `X-Moho-Webhook-Id`。不要自创第三种签名。

## 拒绝语义

| 情况 | HTTP | `data.code` |
| --- | --- | --- |
| 未注册 uuid | 404 | `unknown_webhook` |
| webhook 停用 / 密钥未配置 | 503 | `webhook_disabled` / `webhook_secret_unconfigured` |
| 无任何签名头 | 401 | `missing_signature` |
| Moho 格式缺时间戳头 | 401 | `missing_timestamp` |
| 时间戳超出 ±300s | 401 | `stale_timestamp` |
| 签名不符（含格式畸形） | 401 | `signature_mismatch` |
| 重复投递（同事件键） | 200 | `duplicate: true`（不重复处理） |
