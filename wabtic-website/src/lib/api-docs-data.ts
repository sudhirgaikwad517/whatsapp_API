import { ApiEndpoint } from '@/types';

// Real Developer API reference — every endpoint here exists in
// apps/backend/src/routes/public-api.routes.ts. Keep the two in sync.
export const API_BASE_URL = 'https://api.wabtic.com/api/v1/public';

const AUTH_HEADERS = {
  Authorization: 'Bearer wbt_live_YOUR_API_KEY',
  'Content-Type': 'application/json',
};

const sendHeaders = {
  ...AUTH_HEADERS,
  'Idempotency-Key': 'order-1042-shipped (optional)',
};

const sentResponse = (type: string) => ({
  success: true,
  data: {
    id: '6f1c2b7e-3a1d-4c55-9a40-2f7b9c1d8e10',
    wamid: 'wamid.HBgMOTE5ODc2NTQzMjEwFQIAERgSQ0Y2',
    to: '+919876543210',
    type,
    status: 'SENT',
    conversationId: 'a3d9c0f2-71b4-4f0e-8a55-1c2d3e4f5a6b',
    createdAt: '2026-10-17T10:00:00.000Z',
  },
});

const insufficientBalance = {
  status: 402,
  title: '402 Insufficient balance',
  body: {
    success: false,
    error: {
      code: 'INSUFFICIENT_BALANCE',
      message: 'Insufficient wallet balance: this message costs ₹1.00 but only ₹0.40 is available. Please recharge your wallet.',
      requestId: '0d5b1c3e-...',
    },
  },
};

const windowExpired = {
  status: 400,
  title: '400 Service window closed',
  body: {
    success: false,
    error: {
      code: 'SERVICE_WINDOW_EXPIRED',
      message:
        'The 24-hour customer service window has expired. You must use an approved WhatsApp Template message to re-engage this contact.',
    },
  },
};

export const API_DOCS_DATA: ApiEndpoint[] = [
  {
    id: 'send-template',
    category: 'Messages',
    title: 'Send Template Message',
    description:
      'Send an APPROVED WhatsApp template to any number, at any time. Use templates to start a conversation or to message someone more than 24 hours after their last reply. Marketing, utility and authentication templates are charged from your wallet — the send is rejected with HTTP 402 if your balance can\'t cover it.',
    method: 'POST',
    endpoint: '/api/v1/public/messages',
    headers: sendHeaders,
    bodyParams: [
      { name: 'type', type: '"template"', required: true, description: 'Message type.' },
      { name: 'to', type: 'string', required: true, description: 'Recipient number with country code, e.g. 919876543210 or +91 98765 43210. A bare 10-digit number is treated as Indian (+91).' },
      { name: 'template.name', type: 'string', required: true, description: 'Exact template name as approved by Meta.' },
      { name: 'template.language', type: 'string', required: false, description: 'Language code, e.g. en_US. Optional when the template exists in only one language.' },
      { name: 'template.components', type: 'array', required: false, description: 'Values for the template variables ({{1}}, {{2}}…), header media and buttons — same shape as Meta Cloud API template components.' },
    ],
    samplePayload: {
      type: 'template',
      to: '919876543210',
      template: {
        name: 'order_update',
        language: 'en_US',
        components: [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: 'Rahul' },
              { type: 'text', text: '#1042' },
            ],
          },
        ],
      },
    },
    sampleResponses: [{ status: 201, title: '201 Created', body: sentResponse('template') }, insufficientBalance],
    codeSamples: {
      curl: `curl -X POST "${API_BASE_URL}/messages" \\
  -H "Authorization: Bearer $WABTIC_API_KEY" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: order-1042-shipped" \\
  -d '{
    "type": "template",
    "to": "919876543210",
    "template": {
      "name": "order_update",
      "language": "en_US",
      "components": [{ "type": "body", "parameters": [
        { "type": "text", "text": "Rahul" },
        { "type": "text", "text": "#1042" }
      ]}]
    }
  }'`,
      node: `const res = await fetch('${API_BASE_URL}/messages', {
  method: 'POST',
  headers: {
    Authorization: \`Bearer \${process.env.WABTIC_API_KEY}\`,
    'Content-Type': 'application/json',
    'Idempotency-Key': 'order-1042-shipped',
  },
  body: JSON.stringify({
    type: 'template',
    to: '919876543210',
    template: {
      name: 'order_update',
      language: 'en_US',
      components: [{ type: 'body', parameters: [
        { type: 'text', text: 'Rahul' },
        { type: 'text', text: '#1042' },
      ]}],
    },
  }),
});
const json = await res.json();
if (!json.success) throw new Error(\`\${json.error.code}: \${json.error.message}\`);
console.log('Message id:', json.data.id);`,
      python: `import os, requests

res = requests.post(
    "${API_BASE_URL}/messages",
    headers={
        "Authorization": f"Bearer {os.environ['WABTIC_API_KEY']}",
        "Idempotency-Key": "order-1042-shipped",
    },
    json={
        "type": "template",
        "to": "919876543210",
        "template": {
            "name": "order_update",
            "language": "en_US",
            "components": [{"type": "body", "parameters": [
                {"type": "text", "text": "Rahul"},
                {"type": "text", "text": "#1042"},
            ]}],
        },
    },
    timeout=30,
)
body = res.json()
if not body["success"]:
    raise RuntimeError(f"{body['error']['code']}: {body['error']['message']}")
print("Message id:", body["data"]["id"])`,
      php: `<?php
$payload = [
  'type' => 'template',
  'to' => '919876543210',
  'template' => [
    'name' => 'order_update',
    'language' => 'en_US',
    'components' => [[ 'type' => 'body', 'parameters' => [
      [ 'type' => 'text', 'text' => 'Rahul' ],
      [ 'type' => 'text', 'text' => '#1042' ],
    ]]],
  ],
];
$ch = curl_init('${API_BASE_URL}/messages');
curl_setopt_array($ch, [
  CURLOPT_POST => true,
  CURLOPT_RETURNTRANSFER => true,
  CURLOPT_HTTPHEADER => [
    'Authorization: Bearer ' . getenv('WABTIC_API_KEY'),
    'Content-Type: application/json',
    'Idempotency-Key: order-1042-shipped',
  ],
  CURLOPT_POSTFIELDS => json_encode($payload),
]);
$body = json_decode(curl_exec($ch), true);
echo $body['success'] ? $body['data']['id'] : $body['error']['message'];`,
    },
  },
  {
    id: 'send-text',
    category: 'Messages',
    title: 'Send Text Message',
    description:
      'Send a free-form text reply. WhatsApp only delivers free-form messages within 24 hours of the customer\'s last message to you — outside that window the API returns 400 SERVICE_WINDOW_EXPIRED and you must send a template instead. Text replies inside the window are free.',
    method: 'POST',
    endpoint: '/api/v1/public/messages',
    headers: sendHeaders,
    bodyParams: [
      { name: 'type', type: '"text"', required: true, description: 'Message type.' },
      { name: 'to', type: 'string', required: true, description: 'Recipient number with country code.' },
      { name: 'text', type: 'string', required: true, description: 'Message body, up to 4096 characters.' },
    ],
    samplePayload: { type: 'text', to: '919876543210', text: 'Your order #1042 has shipped!' },
    sampleResponses: [{ status: 201, title: '201 Created', body: sentResponse('text') }, windowExpired],
    codeSamples: {
      curl: `curl -X POST "${API_BASE_URL}/messages" \\
  -H "Authorization: Bearer $WABTIC_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"type":"text","to":"919876543210","text":"Your order #1042 has shipped!"}'`,
      node: `const res = await fetch('${API_BASE_URL}/messages', {
  method: 'POST',
  headers: {
    Authorization: \`Bearer \${process.env.WABTIC_API_KEY}\`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({ type: 'text', to: '919876543210', text: 'Your order #1042 has shipped!' }),
});
console.log(await res.json());`,
      python: `import os, requests

res = requests.post(
    "${API_BASE_URL}/messages",
    headers={"Authorization": f"Bearer {os.environ['WABTIC_API_KEY']}"},
    json={"type": "text", "to": "919876543210", "text": "Your order #1042 has shipped!"},
    timeout=30,
)
print(res.json())`,
      php: `<?php
$ch = curl_init('${API_BASE_URL}/messages');
curl_setopt_array($ch, [
  CURLOPT_POST => true,
  CURLOPT_RETURNTRANSFER => true,
  CURLOPT_HTTPHEADER => ['Authorization: Bearer ' . getenv('WABTIC_API_KEY'), 'Content-Type: application/json'],
  CURLOPT_POSTFIELDS => json_encode(['type' => 'text', 'to' => '919876543210', 'text' => 'Your order #1042 has shipped!']),
]);
echo curl_exec($ch);`,
    },
  },
  {
    id: 'send-media',
    category: 'Messages',
    title: 'Send Media Message',
    description:
      'Send an image, video, audio file or document by public URL. Same 24-hour rule as text messages. The URL must be publicly downloadable over HTTPS — WhatsApp fetches it directly.',
    method: 'POST',
    endpoint: '/api/v1/public/messages',
    headers: sendHeaders,
    bodyParams: [
      { name: 'type', type: '"image" | "video" | "audio" | "document"', required: true, description: 'Media type.' },
      { name: 'to', type: 'string', required: true, description: 'Recipient number with country code.' },
      { name: 'media.url', type: 'string', required: true, description: 'Public HTTPS URL of the file.' },
      { name: 'media.caption', type: 'string', required: false, description: 'Caption (image, video, document), up to 1024 characters.' },
      { name: 'media.filename', type: 'string', required: false, description: 'File name shown to the customer (documents).' },
    ],
    samplePayload: {
      type: 'document',
      to: '919876543210',
      media: { url: 'https://example.com/invoices/1042.pdf', filename: 'invoice-1042.pdf', caption: 'Your invoice' },
    },
    sampleResponses: [{ status: 201, title: '201 Created', body: sentResponse('document') }, windowExpired],
    codeSamples: {
      curl: `curl -X POST "${API_BASE_URL}/messages" \\
  -H "Authorization: Bearer $WABTIC_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"type":"document","to":"919876543210","media":{"url":"https://example.com/invoices/1042.pdf","filename":"invoice-1042.pdf","caption":"Your invoice"}}'`,
      node: `await fetch('${API_BASE_URL}/messages', {
  method: 'POST',
  headers: { Authorization: \`Bearer \${process.env.WABTIC_API_KEY}\`, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    type: 'image',
    to: '919876543210',
    media: { url: 'https://example.com/products/shoe.jpg', caption: 'New arrival 👟' },
  }),
});`,
      python: `requests.post(
    "${API_BASE_URL}/messages",
    headers={"Authorization": f"Bearer {os.environ['WABTIC_API_KEY']}"},
    json={
        "type": "document",
        "to": "919876543210",
        "media": {"url": "https://example.com/invoices/1042.pdf", "filename": "invoice-1042.pdf"},
    },
    timeout=30,
)`,
      php: `<?php
$payload = ['type' => 'image', 'to' => '919876543210', 'media' => ['url' => 'https://example.com/products/shoe.jpg', 'caption' => 'New arrival']];
$ch = curl_init('${API_BASE_URL}/messages');
curl_setopt_array($ch, [
  CURLOPT_POST => true,
  CURLOPT_RETURNTRANSFER => true,
  CURLOPT_HTTPHEADER => ['Authorization: Bearer ' . getenv('WABTIC_API_KEY'), 'Content-Type: application/json'],
  CURLOPT_POSTFIELDS => json_encode($payload),
]);
echo curl_exec($ch);`,
    },
  },
  {
    id: 'get-message',
    category: 'Messages',
    title: 'Get Message Status',
    description:
      'Look up a message you sent by the id returned from POST /messages. Status moves SENT → DELIVERED → READ, or becomes FAILED with Meta\'s error code and reason. Prefer webhooks for real-time updates instead of polling.',
    method: 'GET',
    endpoint: '/api/v1/public/messages/{id}',
    headers: { Authorization: AUTH_HEADERS.Authorization },
    bodyParams: [],
    samplePayload: null,
    sampleResponses: [
      {
        status: 200,
        title: '200 OK',
        body: {
          success: true,
          data: {
            id: '6f1c2b7e-3a1d-4c55-9a40-2f7b9c1d8e10',
            wamid: 'wamid.HBgMOTE5ODc2NTQzMjEwFQIAERgSQ0Y2',
            to: '+919876543210',
            conversationId: 'a3d9c0f2-71b4-4f0e-8a55-1c2d3e4f5a6b',
            direction: 'OUTBOUND',
            type: 'TEMPLATE',
            status: 'READ',
            errorCode: null,
            errorMessage: null,
            sentAt: '2026-10-17T10:00:00.000Z',
            deliveredAt: '2026-10-17T10:00:02.000Z',
            readAt: '2026-10-17T10:03:41.000Z',
            createdAt: '2026-10-17T10:00:00.000Z',
          },
        },
      },
    ],
    codeSamples: {
      curl: `curl "${API_BASE_URL}/messages/6f1c2b7e-3a1d-4c55-9a40-2f7b9c1d8e10" \\
  -H "Authorization: Bearer $WABTIC_API_KEY"`,
      node: `const res = await fetch(\`${API_BASE_URL}/messages/\${messageId}\`, {
  headers: { Authorization: \`Bearer \${process.env.WABTIC_API_KEY}\` },
});
const { data } = await res.json();
console.log(data.status);`,
      python: `res = requests.get(
    f"${API_BASE_URL}/messages/{message_id}",
    headers={"Authorization": f"Bearer {os.environ['WABTIC_API_KEY']}"},
)
print(res.json()["data"]["status"])`,
      php: `<?php
$ch = curl_init('${API_BASE_URL}/messages/' . $messageId);
curl_setopt_array($ch, [CURLOPT_RETURNTRANSFER => true, CURLOPT_HTTPHEADER => ['Authorization: Bearer ' . getenv('WABTIC_API_KEY')]]);
echo curl_exec($ch);`,
    },
  },
  {
    id: 'list-templates',
    category: 'Templates',
    title: 'List Approved Templates',
    description:
      'Every APPROVED template on your connected number, with its language, category (which decides its price) and components, so you know which variables to fill.',
    method: 'GET',
    endpoint: '/api/v1/public/templates',
    headers: { Authorization: AUTH_HEADERS.Authorization },
    bodyParams: [],
    samplePayload: null,
    sampleResponses: [
      {
        status: 200,
        title: '200 OK',
        body: {
          success: true,
          data: [
            {
              name: 'order_update',
              language: 'en_US',
              category: 'UTILITY',
              components: [{ type: 'BODY', text: 'Hi {{1}}, your order {{2}} has shipped.' }],
            },
            {
              name: 'login_otp',
              language: 'en_US',
              category: 'AUTHENTICATION',
              components: [{ type: 'BODY', text: '{{1}} is your verification code.' }],
            },
          ],
        },
      },
    ],
    codeSamples: {
      curl: `curl "${API_BASE_URL}/templates" -H "Authorization: Bearer $WABTIC_API_KEY"`,
      node: `const res = await fetch('${API_BASE_URL}/templates', {
  headers: { Authorization: \`Bearer \${process.env.WABTIC_API_KEY}\` },
});
console.log((await res.json()).data);`,
      python: `res = requests.get("${API_BASE_URL}/templates", headers={"Authorization": f"Bearer {os.environ['WABTIC_API_KEY']}"})
print(res.json()["data"])`,
      php: `<?php
$ch = curl_init('${API_BASE_URL}/templates');
curl_setopt_array($ch, [CURLOPT_RETURNTRANSFER => true, CURLOPT_HTTPHEADER => ['Authorization: Bearer ' . getenv('WABTIC_API_KEY')]]);
echo curl_exec($ch);`,
    },
  },
  {
    id: 'get-balance',
    category: 'Billing',
    title: 'Get Wallet Balance',
    description:
      'Your current spendable wallet balance — what template sends can still use, after unbilled usage and in-flight sends are subtracted. Check it before a large batch, or alert yourself when it runs low.',
    method: 'GET',
    endpoint: '/api/v1/public/balance',
    headers: { Authorization: AUTH_HEADERS.Authorization },
    bodyParams: [],
    samplePayload: null,
    sampleResponses: [{ status: 200, title: '200 OK', body: { success: true, data: { balance: 482.6, currency: 'INR' } } }],
    codeSamples: {
      curl: `curl "${API_BASE_URL}/balance" -H "Authorization: Bearer $WABTIC_API_KEY"`,
      node: `const res = await fetch('${API_BASE_URL}/balance', {
  headers: { Authorization: \`Bearer \${process.env.WABTIC_API_KEY}\` },
});
const { data } = await res.json();
if (data.balance < 100) console.warn('Wabtic wallet is running low:', data.balance);`,
      python: `res = requests.get("${API_BASE_URL}/balance", headers={"Authorization": f"Bearer {os.environ['WABTIC_API_KEY']}"})
print(res.json()["data"]["balance"])`,
      php: `<?php
$ch = curl_init('${API_BASE_URL}/balance');
curl_setopt_array($ch, [CURLOPT_RETURNTRANSFER => true, CURLOPT_HTTPHEADER => ['Authorization: Bearer ' . getenv('WABTIC_API_KEY')]]);
echo curl_exec($ch);`,
    },
  },
];

export const API_ERRORS: Array<{ status: string; code: string; meaning: string }> = [
  { status: '401', code: 'API_KEY_REQUIRED / INVALID_API_KEY', meaning: 'Key missing, wrong, or revoked.' },
  { status: '402', code: 'INSUFFICIENT_BALANCE', meaning: 'Wallet can\'t cover this template message. Recharge and retry.' },
  { status: '403', code: 'ORG_SUSPENDED / PLAN_EXPIRED', meaning: 'Organization suspended or subscription expired.' },
  { status: '403', code: 'WALLET_FROZEN', meaning: 'Wallet frozen by support.' },
  { status: '403', code: 'CONTACT_OPTED_OUT', meaning: 'Contact replied STOP — marketing templates are blocked for them (utility/OTP still allowed).' },
  { status: '403', code: 'MESSAGING_PAUSED', meaning: 'Sending was auto-paused to protect your number (Meta flagged the account, quality dropped, or failures spiked). error.message says why.' },
  { status: '403', code: 'HIGH_RISK_CONTENT', meaning: 'Marketing template contains content WhatsApp treats as high-risk (trading tips, crypto, guaranteed returns, gambling, loans, Telegram links). Contact support for a business review.' },
  { status: '403', code: 'QUALITY_LOW / WABA_SUSPENDED', meaning: 'Your number quality is red, or Meta suspended the number — marketing (or all) sending is blocked.' },
  { status: '429', code: 'DAILY_LIMIT_REACHED', meaning: 'Your number reached its safe 24-hour limit of new recipients. Try again later.' },
  { status: '429', code: 'FREQUENCY_CAPPED', meaning: 'This contact already got a marketing message in the last 24h (or 3 in 7 days).' },
  { status: '400', code: 'SERVICE_WINDOW_EXPIRED', meaning: 'Text/media sent outside the 24h window. Send a template instead.' },
  { status: '400', code: 'INVALID_PHONE_NUMBER', meaning: '"to" is not a valid number with country code.' },
  { status: '400', code: 'TEMPLATE_NOT_APPROVED / TEMPLATE_LANGUAGE_REQUIRED', meaning: 'Template isn\'t approved, or exists in several languages and none was given.' },
  { status: '404', code: 'TEMPLATE_NOT_FOUND / MESSAGE_NOT_FOUND / NO_WHATSAPP_ACCOUNT', meaning: 'The named resource doesn\'t exist.' },
  { status: '409', code: 'IDEMPOTENCY_REQUEST_IN_PROGRESS', meaning: 'A request with this Idempotency-Key is still running. Retry in a moment.' },
  { status: '422', code: 'IDEMPOTENCY_KEY_REUSED', meaning: 'Same Idempotency-Key sent with a different body.' },
  { status: '422', code: 'VALIDATION_ERROR', meaning: 'Body failed validation — see error.details for each field.' },
  { status: '429', code: 'RATE_LIMIT_EXCEEDED', meaning: 'More than 120 requests/minute for this key.' },
  { status: '4xx/5xx', code: 'META_MESSAGE_FAILED', meaning: 'WhatsApp rejected the message; error.message carries Meta\'s reason.' },
];

export const WEBHOOK_VERIFY_SAMPLES = {
  node: `// Express — read the RAW body: the signature is over the exact bytes sent.
const crypto = require('crypto');
const express = require('express');
const app = express();

app.post('/wabtic/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  const timestamp = req.header('X-Wabtic-Timestamp');
  const signature = req.header('X-Wabtic-Signature') || '';
  const expected = 'sha256=' + crypto
    .createHmac('sha256', process.env.WABTIC_WEBHOOK_SECRET)
    .update(\`\${timestamp}.\${req.body}\`)
    .digest('hex');

  const valid = signature.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  const fresh = Math.abs(Date.now() / 1000 - Number(timestamp)) < 300;
  if (!valid || !fresh) return res.sendStatus(401);

  const event = JSON.parse(req.body);
  // Retries reuse the same event.id — skip ids you've already processed.
  if (event.event === 'message.status') {
    console.log(event.data.id, '→', event.data.status);
  } else if (event.event === 'message.received') {
    console.log('New message from', event.data.from, ':', event.data.text);
  }
  res.sendStatus(200);
});`,
  python: `# Flask
import hashlib, hmac, os, time
from flask import Flask, request, abort

app = Flask(__name__)
SECRET = os.environ["WABTIC_WEBHOOK_SECRET"].encode()

@app.post("/wabtic/webhook")
def wabtic_webhook():
    timestamp = request.headers.get("X-Wabtic-Timestamp", "")
    signature = request.headers.get("X-Wabtic-Signature", "")
    body = request.get_data()  # raw bytes
    expected = "sha256=" + hmac.new(SECRET, f"{timestamp}.".encode() + body, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(signature, expected) or abs(time.time() - int(timestamp or 0)) > 300:
        abort(401)

    event = request.get_json()
    if event["event"] == "message.status":
        print(event["data"]["id"], "->", event["data"]["status"])
    return "", 200`,
  php: `<?php
$body = file_get_contents('php://input');
$timestamp = $_SERVER['HTTP_X_WABTIC_TIMESTAMP'] ?? '';
$signature = $_SERVER['HTTP_X_WABTIC_SIGNATURE'] ?? '';
$expected = 'sha256=' . hash_hmac('sha256', $timestamp . '.' . $body, getenv('WABTIC_WEBHOOK_SECRET'));

if (!hash_equals($expected, $signature) || abs(time() - (int)$timestamp) > 300) {
  http_response_code(401);
  exit;
}

$event = json_decode($body, true);
if ($event['event'] === 'message.status') {
  error_log($event['data']['id'] . ' -> ' . $event['data']['status']);
}
http_response_code(200);`,
};

export const WEBHOOK_EVENT_SAMPLES = {
  status: {
    id: 'evt_8a7c1f0e-2b3d-4e5f-9a1b-2c3d4e5f6a7b',
    event: 'message.status',
    createdAt: '2026-10-17T10:00:02.120Z',
    data: {
      id: '6f1c2b7e-3a1d-4c55-9a40-2f7b9c1d8e10',
      wamid: 'wamid.HBgMOTE5ODc2NTQzMjEwFQIAERgSQ0Y2',
      to: '+919876543210',
      status: 'DELIVERED',
      errorCode: null,
      errorMessage: null,
      timestamp: '2026-10-17T10:00:02.000Z',
    },
  },
  received: {
    id: 'evt_1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e',
    event: 'message.received',
    createdAt: '2026-10-17T10:05:00.300Z',
    data: {
      id: '9e8d7c6b-5a4f-4e3d-2c1b-0a9f8e7d6c5b',
      wamid: 'wamid.HBgMOTE5ODc2NTQzMjEwFQIAEhgUM0E',
      from: '+919876543210',
      contactName: 'Rahul',
      type: 'text',
      text: 'When will it arrive?',
      buttonReplyId: null,
      listReplyId: null,
      mediaId: null,
      conversationId: 'a3d9c0f2-71b4-4f0e-8a55-1c2d3e4f5a6b',
      receivedAt: '2026-10-17T10:05:00.000Z',
    },
  },
};
