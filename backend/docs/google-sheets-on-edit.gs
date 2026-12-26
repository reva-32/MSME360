/**
 * MSME-360 Google Sheets Inventory on-edit notifier.
 *
 * Install this as an installable "On edit" trigger for the spreadsheet owner.
 * Store MSME360_WEBHOOK_URL, MSME360_WEBHOOK_SECRET and MSME360_TENANT_ID in
 * Apps Script > Project Settings > Script Properties. Do not hardcode secrets.
 */
function notifyMsme360InventoryEdit(e) {
  if (!e || !e.range || !e.source) return;
  const sheet = e.range.getSheet();
  if (sheet.getName() !== 'Inventory' || e.range.getRow() < 2) return;

  const props = PropertiesService.getScriptProperties();
  const url = props.getProperty('MSME360_WEBHOOK_URL');
  const secret = props.getProperty('MSME360_WEBHOOK_SECRET');
  const tenantId = props.getProperty('MSME360_TENANT_ID');
  if (!url || !secret || !tenantId) {
    console.error('MSME-360 webhook configuration is incomplete.');
    return;
  }

  const response = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-msme360-sheet-secret': secret },
    payload: JSON.stringify({ tenantId: tenantId }),
    muteHttpExceptions: true,
  });
  const status = response.getResponseCode();
  if (status < 200 || status >= 300) {
    console.error('MSME-360 inventory sync notification failed: HTTP ' + status);
  }
}

/**
 * Run once manually while signed into the spreadsheet owner's Google account.
 * This creates the installable trigger required for UrlFetchApp permissions.
 */
function installMsme360InventoryEditTrigger() {
  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  ScriptApp.getProjectTriggers()
    .filter(function (trigger) {
      return trigger.getHandlerFunction() === 'notifyMsme360InventoryEdit';
    })
    .forEach(function (trigger) { ScriptApp.deleteTrigger(trigger); });

  ScriptApp.newTrigger('notifyMsme360InventoryEdit')
    .forSpreadsheet(spreadsheet)
    .onEdit()
    .create();
}
