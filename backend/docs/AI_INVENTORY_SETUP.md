# MSME-360 AI and Inventory Setup

## Gemini
Add `GEMINI_API_KEY` to the Render backend environment and redeploy. The message analyzer uses Gemini as its primary structured extraction provider when this key is present. Groq remains an optional compatibility fallback if `GROQ_API_KEY` is also configured. The application uses deterministic fallback extraction if no provider is configured. Never put the key in Vercel or frontend variables.

## Google Sheets (one-time Google Cloud setup)
1. Open the Google Cloud project used for the service account.
2. Enable **Google Sheets API** in APIs & Services → Library.
3. Create/select a service account and create a JSON key.
4. Add Render backend variables: `GOOGLE_CLIENT_EMAIL` (service account email), `GOOGLE_PRIVATE_KEY` (private key; preserve newlines / escaped `\n`), and optionally `GOOGLE_PROJECT_ID`.
5. Create a Google spreadsheet with a tab named `Inventory`.
6. Share the spreadsheet with the service account email as Editor.
7. In MSME-360 → Inventory, paste the spreadsheet ID and connect.
8. Use **Push to Sheets** to initialise the tab from MongoDB, or **Pull from Sheets** to import sheet edits.

The service account does not automatically grant the business owner access to a spreadsheet. Create/share the sheet from the owner's Google account. MongoDB remains canonical; Sheets is a synchronised editing surface. The backend now stores a per-tenant sync baseline and detects whether MongoDB, the sheet, or both changed since the last sync. If both changed, the sync returns HTTP 409 instead of silently overwriting one side. If only the destination copy has unimported edits, the UI asks you to sync in the safe direction first. For a genuine two-sided conflict, the Inventory page shows **Use app inventory** and **Use Google Sheets** actions; choose one deliberately to overwrite the other copy and establish a new baseline. The app does not attempt unsafe automatic row-level merges. Removing a row in Sheets does not delete/archive its MongoDB inventory record; archive products from the app so accidental row deletion cannot erase stock history.

### Automatic sheet edit notifications
1. Add `GOOGLE_SHEETS_WEBHOOK_SECRET` to Render (a long random value).
2. Open the spreadsheet → Extensions → Apps Script and paste `backend/docs/google-sheets-on-edit.gs`.
3. In Apps Script → Project Settings → Script Properties, add `MSME360_WEBHOOK_URL` = `https://msme-backend-service-9uux.onrender.com/api/webhook/sheets`, `MSME360_WEBHOOK_SECRET` = the same secret, and `MSME360_TENANT_ID` = the tenant's MongoDB user ID.
4. Run `installMsme360InventoryEditTrigger` once and grant the requested permissions. This must be an installable trigger; a simple `onEdit` trigger cannot reliably call the external webhook.
5. Edit a data row in the `Inventory` tab. The script sends a signed notification; the backend queues a tenant-scoped pull job. The same conflict checks apply, so a sheet edit will not blindly overwrite newer MongoDB changes.

## Inventory CSV
Supported headers: Product Name/Name, SKU, Aliases, Brand, Model, Variant/Size/Colour, Unit, Stock On Hand/Available Stock/Stock/Quantity, Reserved Stock, Reorder Point/Reorder Level, Unit Price/Price. Quote cells containing commas or line breaks. Duplicate SKUs in one CSV are rejected.

## Customer orders and procurement

When an inbound message is classified as an order and every extracted product has a positive quantity, draft generation creates a tenant-scoped **proposed** order linked to the source message. Repeated processing of the same message reuses that proposal. No customer order is confirmed and no stock is deducted automatically.

Open **Orders & Procurement** in the app to review the product matches and stock snapshot. The owner can approve the order, reject it, or plan replenishment. Approval requires every product to be matched to inventory and sufficient live stock; the stock deduction, order status and stock movement records are committed in one MongoDB transaction.

For a proposed order with a shortage, **Plan procurement** calculates the immediate shortage plus any configured reorder buffer and ranks the tenant's matching vendor items. The owner approves the purchase request. After physically checking the supplier delivery, use **Mark goods received**; inventory and the receipt history are updated in one transaction. The originating proposed order's stock snapshot is refreshed after receipt.

Owner shipment tracking is available on confirmed/fulfilled customer orders and approved/received supplier purchase requests. Enter the carrier, tracking/AWB number, HTTPS tracking page, estimated delivery and status; each status change is retained in a timeline. Carrier polling/webhook adapters are not configured yet, so status updates remain owner-maintained and are not represented as live carrier scans. Customer fulfillment and supplier goods-received confirmation remain owner actions. MongoDB transaction support is required for safe approval, cancellation and receipt operations; the API fails closed rather than using a non-transactional stock fallback.

## OCR
OCR is for images and scanned documents; ordinary email bodies should go directly to the message analyzer. The existing OCR route is retained.

## Gmail live sync and Render Free
The Gmail watch, Pub/Sub webhook, polling scheduler and MongoDB job worker are retained. Gmail attachments with supported image/PDF MIME types are now queued as separate OCR jobs after the source email is persisted. Image attachments are passed through Tesseract/sharp and Gemini invoice parsing; PDFs first use text extraction and fall back to the OCR image pipeline when the host's PDF rasterizer supports it. OCR results are attached to the inbox event; attachment bytes are not stored in MongoDB. Unsupported types and files over 10 MB are skipped.

Render Free instances can sleep, so in-process polling is not an always-on worker. For scheduled catch-up, add `GMAIL_MAINTENANCE_SECRET` to Render and configure an external scheduler (for example, cron-job.org or Google Cloud Scheduler) to POST to `https://msme-backend-service-9uux.onrender.com/api/webhook/gmail/maintenance` with header `x-msme360-maintenance-secret: YOUR_SECRET`. A 202 response means catch-up and watch-renewal jobs were durably queued; a 503 means retry after the instance/database is ready. This is best-effort catch-up, not a 24/7 uptime guarantee. For guaranteed processing, use an always-on worker/webhook host and correctly configured Google Pub/Sub push subscription.

## Security
Never commit API keys, service-account JSON files, OAuth tokens or mailbox contents. Inventory APIs are tenant-scoped and stock changes are recorded in StockMovement.


## Gmail Pub/Sub live notifications (one-time Google Cloud setup)

The existing webhook endpoint is `https://msme-backend-service-9uux.onrender.com/api/webhook/gmail`.

1. In the Google Cloud project used by Gmail OAuth, enable **Gmail API** and **Pub/Sub API**.
2. Create a Pub/Sub topic, for example `gmail-inbox-events`.
3. Grant the Gmail API service agent `gmail-api-push@system.gserviceaccount.com` the Pub/Sub Publisher role on that topic.
4. Set Render backend variable `GOOGLE_PUBSUB_TOPIC` to the full topic resource name: `projects/PROJECT_ID/topics/gmail-inbox-events`.
5. Create a push subscription for that topic. Set its endpoint to the webhook URL above and configure an OIDC token. Set `GOOGLE_PUBSUB_AUDIENCE` to the exact audience configured on that push subscription.
6. The Pub/Sub push-auth service account must be configured according to Google's Pub/Sub authenticated push requirements. Do not use a public unauthenticated subscription.
7. Reconnect Gmail in MSME-360 if Google consent asks for updated scopes. The existing watch renewal job renews watches daily.
8. Test by sending a new email to the connected mailbox and checking the backend logs for a verified Gmail notification and successful history sync.

The Smart Inbox already refreshes its conversation list periodically. That only refreshes the browser view; it does not fetch mail from Gmail. Gmail ingestion depends on the backend scheduler or Pub/Sub notification. Render Free can sleep, so notifications can be delayed by cold starts and the in-process five-minute polling timer is not guaranteed to run while the instance is asleep. For reliable 24/7 ingestion, an always-available webhook/worker host is still required.
