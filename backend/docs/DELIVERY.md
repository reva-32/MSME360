# Reply delivery (Phase 4)

`services/deliveryService.js` is the only module allowed to send replies. Both
manual replies (`POST /api/messages/reply`) and approved AI drafts
(`POST /api/drafts/:id/approve`) go through it.

## Safety properties

- **Atomic claim:** an approved draft is updated `approved -> sending` with a
  conditional atomic update before any Gmail API call. Concurrent approvals race
  on that update; only the winner sends.
- **Deterministic identity:** a deterministic `<msme360.<hash>@domain>`
  `Message-ID` and an `X-MSME360-Delivery-Key` header are persisted on the draft
  before sending.
- **Threading and recipient:** the Gmail `threadId` is sent as
  `requestBody.threadId`. `In-Reply-To` and `References` use RFC message IDs,
  never the Gmail thread id. The recipient prefers `Reply-To` over `From`.
- **Timeout handling:** a timeout/network-ambiguous send is searched in Gmail by
  `rfc822msgid:<Message-ID>` and then by scanning recent `SENT` metadata headers
  (`Message-ID`, `X-Google-Original-Message-ID`, `X-MSME360-Delivery-Key`).
  Found => `sent`; not found/ambiguous => `unconfirmed`, with no automatic
  retry. An explicit retry reconciles again and blocks resend of an
  `unconfirmed` draft unless `confirmNotSent` is explicitly set.
- **Honest status:** Gmail API acceptance is recorded as `sent`
  (`gmail_api_accepted`). It is not proof of customer delivery or reading.

## Gmail custom Message-ID limitation

No live Gmail send was available in this environment, so preservation could not
be empirically verified against a real mailbox. Gmail's public send docs only
guarantee RFC 2822 raw MIME and threading headers; public reports conflict on
whether Gmail preserves a custom `Message-ID` (some report preserving a
well-formed `<id@domain>` value, others report Gmail overwriting/normalizing it,
sometimes preserving the original in `X-Google-Original-Message-ID`).

Because preservation is not guaranteed, delivery never relies on the custom
`Message-ID` alone. It emits a strict angle-bracketed RFC 5322 value, sends the
custom delivery key header, and reconciles using both `rfc822msgid` search and
the recent-SENT header scan. When neither proves acceptance, the safe result is
`unconfirmed`, not a blind resend.
