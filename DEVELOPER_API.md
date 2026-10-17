# Wabtic Developer API

Send WhatsApp messages from your own app or server through your organization's connected WhatsApp number. The full interactive docs are at **https://wabtic.com/?tab=docs**. This file is the short reference.

- **Base URL:** `https://api.wabtic.com/api/v1/public`
- **Auth:** `Authorization: Bearer wbt_live_...`. `X-API-Key` also works. The org owner creates keys in **Settings → Developer API**.
- Messages sent through the API appear in the Inbox and are billed from the wallet.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| POST | `/messages` | Send a `template`, `text`, `image`, `video`, `audio` or `document` message |
| GET | `/messages/:id` | Get delivery status (`SENT` → `DELIVERED` → `READ`, or `FAILED`) |
| GET | `/templates` | List APPROVED templates with category and components |
| GET | `/balance` | Get the spendable wallet balance |

### Request body for POST /messages

```jsonc
// template: allowed any time
{ "type": "template", "to": "919876543210",
  "template": { "name": "order_update", "language": "en_US",
                "components": [{ "type": "body", "parameters": [{ "type": "text", "text": "Rahul" }] }] } }

// text: only within 24h of the customer's last message
{ "type": "text", "to": "919876543210", "text": "Your order has shipped!" }

// media: same 24h rule; media.url must be public https
{ "type": "document", "to": "919876543210",
  "media": { "url": "https://example.com/invoice.pdf", "filename": "invoice.pdf", "caption": "Invoice" } }
```

- `to` must include the country code. A bare 10-digit number gets `91` added.
- `template.language` can be left out when the template exists in only one language.

## 24-hour rule

Text and media messages only work within 24 hours of the customer's **last inbound message**. Sending a template does not open this window; only a customer reply does. Outside the window the API returns `400 SERVICE_WINDOW_EXPIRED`, and you need to send a template instead.

## Billing

| Message | Charge |
|---|---|
| Marketing template | Every message |
| Authentication (OTP) template | Every message |
| Utility template | Every message, except free if the customer messaged you within the last 24h |
| Text/media reply inside the window | Free |

- The charge is checked and held before the message is sent. If the wallet can't cover it, nothing is sent and the API returns `402 INSUFFICIENT_BALANCE`.
- Parallel requests cannot overspend the wallet.
- `FAILED` messages are not charged.

## Safe retries

Send an `Idempotency-Key: <unique-id>` header on `POST /messages`.

- **Same key and same body within 24h:** you get the original message back with `200` and `Idempotent-Replayed: true`. Nothing is sent again.
- **Same key while the first request is still running:** `409 IDEMPOTENCY_REQUEST_IN_PROGRESS`.
- **Same key with a different body:** `422 IDEMPOTENCY_KEY_REUSED`.
- **First attempt failed:** the key is released, so you can retry with it.

## Webhooks

Set an https URL in **Settings → Developer API**. A signing secret (`whsec_...`) is shown once.

**Events**

- `message.status`: delivery status changed. Statuses only move forward.
- `message.received`: a customer messaged your number.

**Headers on each request**

- `X-Wabtic-Event`
- `X-Wabtic-Event-Id`
- `X-Wabtic-Timestamp`
- `X-Wabtic-Signature: sha256=<hex>`, an HMAC-SHA256 of `` `${timestamp}.${rawBody}` ``

**Verify (Node)**

```js
const expected = 'sha256=' + crypto.createHmac('sha256', SECRET).update(`${timestamp}.${rawBody}`).digest('hex');
// compare with crypto.timingSafeEqual, and reject timestamps older than 5 minutes
```

**Delivery rules**

- Return `2xx` within 10s.
- Timeouts, `5xx`, `408` and `429` are retried up to 6 times with exponential backoff. Other `4xx` responses are not retried.
- A retry keeps the same event id, so use it to drop duplicates.
- Redirects are not followed.
- URLs that point to private or internal addresses are rejected.

## Errors

Every error looks like `{ "success": false, "error": { "code", "message", "requestId" } }`.

| HTTP | code |
|---|---|
| 401 | `API_KEY_REQUIRED`, `INVALID_API_KEY` |
| 402 | `INSUFFICIENT_BALANCE` |
| 403 | `ORG_SUSPENDED`, `PLAN_EXPIRED`, `WALLET_FROZEN`, `CONTACT_OPTED_OUT` (marketing only) |
| 400 | `SERVICE_WINDOW_EXPIRED`, `INVALID_PHONE_NUMBER`, `TEMPLATE_NOT_APPROVED`, `TEMPLATE_LANGUAGE_REQUIRED` |
| 404 | `TEMPLATE_NOT_FOUND`, `MESSAGE_NOT_FOUND`, `NO_WHATSAPP_ACCOUNT` |
| 409 / 422 | `IDEMPOTENCY_REQUEST_IN_PROGRESS` / `IDEMPOTENCY_KEY_REUSED`, `VALIDATION_ERROR` |
| 403 | `MESSAGING_PAUSED`, `HIGH_RISK_CONTENT`, `QUALITY_LOW`, `WABA_SUSPENDED` — safety guards protecting the number |
| 429 | `RATE_LIMIT_EXCEEDED` (120 requests/min per key), `DAILY_LIMIT_REACHED`, `FREQUENCY_CAPPED` (1 marketing/24h, 3/7d per contact) |
| 4xx/5xx | `META_MESSAGE_FAILED` (Meta's reason is in `message`) |
